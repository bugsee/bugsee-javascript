import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import type { ReportingRequest } from './reporting';

// Round 16: a report LIST a handler left with an enormous length (a sparse list of length 2^32-1, a Proxy of length 2^53) was walked to
// its length by every reader: labels and signatures took about 43 s, attachments never ended. Holes cost the readers no budget. A list
// longer than MAX_REPORT_LIST is a problem of its own: left out (emptied), told, and never walked.

/** A list of `length` (holes) whose entries past `ceiling` reads THROW and whose length then reads 0: an unbounded walk ends, and fails. */
function tripwire(length: number, ceiling = 50_000, holes = false) {
  const state = { reads: 0, tripped: false };
  const count = (): void => {
    state.reads += 1;
    if (state.reads > ceiling) {
      state.tripped = true;
      throw new Error('tripwire: walked past the ceiling');
    }
  };
  const list = new Proxy([] as unknown[], {
    get(target, key, receiver) {
      if (key === 'length') return state.tripped ? 0 : length;
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        count();
        return undefined;
      }
      return Reflect.get(target, key, receiver);
    },
    // `holes`: every index is a hole, as in a sparse list, so `every`/`filter` SKIP each one (asking `has`, never `get`): the walk is
    // counted at `has` and fails only by its length.
    has: (_target, key) => {
      const index = typeof key === 'string' && /^\d+$/.test(key);
      if (index && holes) count();
      return index && !holes && Number(key) < length;
    },
  });
  return { list, state };
}

function setup() {
  const sent: Array<{ body: Uint8Array }> = [];
  const markers: ReportMarker[] = [];
  const errors: string[] = [];
  const store: ReportMarkerStore = {
    put: (marker) => {
      markers.push(marker);
    },
    list: () => [],
    remove: () => {},
  };
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    reportMarkers: { store, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  /** The sent bundle's request.json (where labels and signatures go). */
  const manifest = (): Record<string, unknown> => {
    const files = unzipSync((sent[0] as { body: Uint8Array }).body);
    return JSON.parse(strFromU8(files['request.json'] as Uint8Array));
  };
  return { client, sent, markers, errors, manifest };
}

const FIELDS = ['labels', 'signatures', 'attachments', 'userAttachments'] as const;
const LENGTHS: Array<[string, number]> = [
  ['2^32-1 (sparse)', 2 ** 32 - 1],
  ['2^53-1 (a Proxy)', Number.MAX_SAFE_INTEGER],
];

describe.each([
  'before',
  'after',
] as const)('a report list a `%s` handler left enormous', (hook) => {
  describe.each(FIELDS)('%s', (field) => {
    it.each(
      LENGTHS.flatMap(
        ([name, length]): Array<[string, number, boolean]> => [
          [`${name}, undefined entries`, length, false],
          [`${name}, holes`, length, true],
        ],
      ),
    )('of length %s: never walked to its length; the report is sent without it', async (_n, length, holes) => {
      const { client, sent, markers, errors, manifest } = setup();
      const { list, state } = tripwire(length, 50_000, holes);
      const edit = (request: ReportingRequest): ReportingRequest => {
        (request.report as unknown as Record<string, unknown>)[field] = list;
        return request;
      };
      client.setReportHandler(hook === 'before' ? { before: edit } : { after: edit as never });
      client.launch();
      expect(await client.logException(new Error('long list'))).toMatchObject({ ok: true });
      expect(state.tripped).toBe(false);
      expect(sent).toHaveLength(1);
      const sentManifest = manifest();
      if (field === 'labels' || field === 'signatures') {
        expect(sentManifest[field]).toBeUndefined();
      }
      // `before` runs ahead of the marker: what it marks carries no such list either.
      if (hook === 'before') {
        const marked = (markers[0] as ReportMarker).request.report as unknown as Record<
          string,
          unknown
        >;
        expect(Array.isArray(marked[field]) ? (marked[field] as unknown[]).length : 0).toBe(0);
      }
      expect(errors.some((text) => /longer than|too long/.test(text))).toBe(true);
    });
  });
});

describe.each([
  'before',
  'after',
] as const)('an attribute list a `%s` handler left enormous', (hook) => {
  it.each(
    LENGTHS.flatMap(
      ([name, length]): Array<[string, number, boolean]> => [
        [`${name}, undefined entries`, length, false],
        [`${name}, holes`, length, true],
      ],
    ),
  )('of length %s: never walked to its length; the other attributes are sent', async (_n, length, holes) => {
    const { client, sent, errors } = setup();
    const { list, state } = tripwire(length, 50_000, holes);
    const edit = (request: ReportingRequest): ReportingRequest => {
      (request.report as unknown as Record<string, unknown>).attributes = {
        tags: list,
        kept: 'yes',
      };
      return request;
    };
    client.setReportHandler(hook === 'before' ? { before: edit } : { after: edit as never });
    client.launch();
    expect(await client.logException(new Error('long attribute'))).toMatchObject({ ok: true });
    expect(state.tripped).toBe(false);
    expect(sent).toHaveLength(1);
    const files = unzipSync((sent[0] as { body: Uint8Array }).body);
    const attrs = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)).attrs;
    expect(attrs.kept).toBe('yes');
    expect(attrs).not.toHaveProperty('tags');
    // Round 17: settled (read once, dropped, told) before anything else reads it.
    expect(errors).toContain(
      'Report lists left out (attributes: 1 list is longer than 1000 entries): the report was sent without them',
    );
  });
});

// No handler at all: a list the APPLICATION passed to `upload` arrives with the request, which is never held against it, so the readers
// bound it themselves: attachments are resolved (limits, names) before anything else reads them; labels by the assembler.
describe.each(['attachments', 'labels'] as const)('an enormous `%s` passed to upload', (option) => {
  it.each(
    LENGTHS.flatMap(
      ([name, length]): Array<[string, number, boolean]> => [
        [`${name}, undefined entries`, length, false],
        [`${name}, holes`, length, true],
      ],
    ),
  )('of length %s: never walked to its length; the report is sent without it', async (_n, length, holes) => {
    const { client, sent, errors, manifest } = setup();
    const { list, state } = tripwire(length, 50_000, holes);
    client.launch();
    expect(await client.upload({ summary: 'long', [option]: list as never })).toMatchObject({
      ok: true,
    });
    expect(state.tripped).toBe(false);
    expect(sent).toHaveLength(1);
    expect(manifest().labels).toBeUndefined();
    expect(errors.some((text) => /longer than 1000 entries/.test(text))).toBe(true);
  });
});

describe('a report list within the bound', () => {
  it('a 1,000-entry attribute list is kept whole', async () => {
    const { client, sent } = setup();
    // One character each: a list's entries count together against the 1,024-character attribute bound (round 21).
    const tags = Array.from({ length: 1_000 }, (_, i) => String(i % 10));
    client.setReportHandler({
      before: (request) => {
        (request.report as unknown as Record<string, unknown>).attributes = { tags };
        return request;
      },
    });
    client.launch();
    await client.logException(new Error('many tags'));
    const files = unzipSync((sent[0] as { body: Uint8Array }).body);
    expect(JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)).attrs.tags).toEqual(tags);
  });

  it('a 1,000-entry list of labels is kept whole', async () => {
    const { client, manifest } = setup();
    const labels = Array.from({ length: 1_000 }, (_, i) => `l${i}`);
    client.setReportHandler({
      before: (request) => {
        (request.report as unknown as Record<string, unknown>).labels = labels;
        return request;
      },
    });
    client.launch();
    await client.logException(new Error('many labels'));
    expect(manifest().labels).toEqual(labels);
  });
});

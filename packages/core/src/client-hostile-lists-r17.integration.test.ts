import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import type { ReportingRequest } from './reporting';

// Round 17. (1) A list whose `length` answers small to the FIRST reads and 2^32-1 after (a hostile Proxy): the check saw 1, a later
// walk saw 2^32-1 and never ended. Each list is now read ONCE into a plain bounded array where the SDK first meets it, and only that
// snapshot is walked. (2) A list that cannot be read (a throwing index getter, a throwing `length`, a revoked Proxy) lost the WHOLE
// report (or threw out of `upload`): only that field is dropped now, told once, and the report is sent.

const BIG = 2 ** 32 - 1;

/** A list whose first `small` length reads answer 1, later ones 2^32-1; an index read past `ceiling` trips (and throws). */
function toctou(small: number, ceiling = 50_000) {
  const state = { lengthReads: 0, reads: 0, tripped: false };
  const count = (): void => {
    state.reads += 1;
    if (state.reads > ceiling) {
      state.tripped = true;
      throw new Error('tripwire: walked past the ceiling');
    }
  };
  const list = new Proxy(['x'] as unknown[], {
    get(target, key, receiver) {
      if (key === 'length') {
        state.lengthReads += 1;
        return state.tripped ? 0 : state.lengthReads <= small ? 1 : BIG;
      }
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        count();
        return 'x';
      }
      return Reflect.get(target, key, receiver);
    },
    has(_target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        count();
        return true;
      }
      return false;
    },
  });
  return { list, state };
}

const UNREADABLE: Array<[string, () => unknown[]]> = [
  [
    'a throwing index getter',
    () => {
      const list = ['a', 'b'];
      Object.defineProperty(list, 1, {
        get() {
          throw new Error('index getter');
        },
      });
      return list;
    },
  ],
  [
    'a throwing length',
    () =>
      new Proxy([] as unknown[], {
        get: (target, key, receiver) => {
          if (key === 'length') throw new Error('length throws');
          return Reflect.get(target, key, receiver);
        },
      }),
  ],
  [
    'a revoked Proxy',
    () => {
      const revocable = Proxy.revocable([] as unknown[], {});
      revocable.revoke();
      return revocable.proxy;
    },
  ],
];

function setup() {
  const sent: Array<{ body: Uint8Array }> = [];
  const markers: string[] = [];
  const errors: string[] = [];
  const store: ReportMarkerStore = {
    put: (marker: ReportMarker) => {
      markers.push(JSON.stringify(marker));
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
  const files = (): Record<string, Uint8Array> =>
    unzipSync((sent[0] as { body: Uint8Array }).body) as Record<string, Uint8Array>;
  const json = (name: string): Record<string, unknown> =>
    JSON.parse(strFromU8(files()[name] as Uint8Array));
  return { client, sent, markers, errors, json };
}

const FIELDS = ['labels', 'signatures', 'attachments', 'userAttachments', 'attributes'] as const;
type Field = (typeof FIELDS)[number];
type Hook = 'before' | 'async before' | 'after';
const HOOKS: Hook[] = ['before', 'async before', 'after'];

/** A handler (of `hook`) that puts `list` at `field` (for `attributes`: one attribute among two). */
function handlerPutting(hook: Hook, field: Field, list: unknown[]) {
  const put = (request: ReportingRequest): void => {
    const report = request.report as unknown as Record<string, unknown>;
    if (field === 'attributes') report.attributes = { tags: list, kept: 'yes' };
    else report[field] = list;
  };
  if (hook === 'after') return { after: (request: ReportingRequest) => put(request) };
  if (hook === 'before') {
    return {
      before: (request: ReportingRequest) => {
        put(request);
        return request;
      },
    };
  }
  return {
    before: async (request: ReportingRequest) => {
      put(request);
      return request;
    },
  };
}

describe.each(HOOKS)('a list a `%s` handler left', (hook) => {
  describe.each(FIELDS)('at %s', (field) => {
    it.each([
      1, 2, 3, 4, 6,
    ])('whose length answers 1 to its first %i reads, then 2^32-1: read once, never walked to 2^32-1; sent', async (small) => {
      const { client, sent, markers } = setup();
      const { list, state } = toctou(small);
      client.setReportHandler(handlerPutting(hook, field, list) as never);
      client.launch();
      expect(await client.logException(new Error('toctou'))).toMatchObject({ ok: true });
      expect(state.tripped).toBe(false);
      expect(state.lengthReads).toBe(1);
      expect(sent).toHaveLength(1);
      if (hook !== 'after') expect(markers.length).toBeGreaterThan(0);
    });

    it.each(
      UNREADABLE,
    )('that is %s: only that field is dropped, told once; sent', async (_name, make) => {
      const { client, sent, errors, json } = setup();
      client.setReportHandler(handlerPutting(hook, field, make()) as never);
      client.launch();
      expect(await client.logException(new Error('unreadable list'))).toMatchObject({ ok: true });
      expect(sent).toHaveLength(1);
      const told = errors.filter((text) => /cannot be read/.test(text));
      expect(told).toEqual([
        `Report lists left out (${field === 'attributes' ? 'attributes: 1 list' : field} cannot be read): the report was sent without them`,
      ]);
      const request = json('request.json');
      expect(request.summary).toBe('unreadable list'); // the rest of the report is sent
      if (field === 'labels' || field === 'signatures') expect(request[field]).toBeUndefined();
      if (field === 'attributes') {
        const attrs = json('manifest.json').attrs as Record<string, unknown>;
        expect(attrs.kept).toBe('yes');
        expect(attrs).not.toHaveProperty('tags');
      }
    });
  });
});

describe('a frozen report a `before` returned with a hostile list', () => {
  it('cannot be settled in place: a neutralized copy built from the snapshot is sent', async () => {
    const { client, sent, json } = setup();
    const { list, state } = toctou(1);
    client.setReportHandler({
      before: (request) => {
        const report = { ...request.report, labels: list } as unknown as ReportingRequest['report'];
        return Object.freeze({ ...request, report: Object.freeze(report) });
      },
    });
    client.launch();
    expect(await client.logException(new Error('frozen'))).toMatchObject({ ok: true });
    expect(state.tripped).toBe(false);
    expect(state.lengthReads).toBe(1);
    expect(sent).toHaveLength(1);
    expect(json('request.json').labels).toEqual(['x']);
  });
});

// The application's own lists, no handler: `upload` and `logException` take them, and never throw out (round 17: `upload` with an
// attachment list that cannot be read threw synchronously).
describe.each([
  [
    'upload attachments',
    (c: ReturnType<typeof setup>['client'], l: unknown[]) =>
      c.upload({ summary: 's', attachments: l as never }),
  ],
  [
    'upload labels',
    (c: ReturnType<typeof setup>['client'], l: unknown[]) =>
      c.upload({ summary: 's', labels: l as never }),
  ],
  [
    'logException labels',
    (c: ReturnType<typeof setup>['client'], l: unknown[]) =>
      c.logException(new Error('s'), { labels: l as never }),
  ],
] as const)('%s', (_name, call) => {
  it.each([
    1, 2, 3, 6,
  ])('whose length answers 1 to its first %i reads: read once; sent', async (small) => {
    const { client, sent } = setup();
    const { list, state } = toctou(small);
    client.launch();
    expect(await call(client, list)).toMatchObject({ ok: true });
    expect(state.tripped).toBe(false);
    expect(state.lengthReads).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it.each(
    UNREADABLE,
  )('that is %s: never throws; that list is dropped, told once; sent', async (_n, make) => {
    const { client, sent, errors } = setup();
    client.launch();
    let result: unknown;
    expect(() => {
      result = call(client, make());
    }).not.toThrow();
    expect(await result).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(errors.filter((text) => text.includes('cannot be read'))).toHaveLength(1);
  });
});

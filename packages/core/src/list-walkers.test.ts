import { describe, expect, it } from 'vitest';
import {
  decodeRequestFromMarker,
  encodeRequestForMarker,
  resolveUserAttachments,
} from './attachments';
import { buildManifest, buildReportMembers, buildRequestJson } from './bundle-assembler';
import { strippedCrash } from './crash-wire';
import { neutralizeRequest, type ReportingRequest, requestSkeleton } from './reporting';

// Round 17 sweep: every reader of a list the SDK did not build reads it ONCE (`snapshotList`) and walks only that copy. A request that
// never went through a handler (forwarded from a renderer or a WebView, recovered from a marker, neutralized) still meets these readers
// directly, so each one is held to it on its own: `length` read once, the walk bounded, and a list that cannot be read never throwing.

const BIG = 2 ** 32 - 1;

/** A list whose FIRST length read answers `first` and every later one 2^32-1; an entry read past `ceiling` trips (and throws). */
function toctou(entry: unknown, first = 1, ceiling = 20_000) {
  const state = { lengthReads: 0, reads: 0, tripped: false };
  const count = (): void => {
    state.reads += 1;
    if (state.reads > ceiling) {
      state.tripped = true;
      throw new Error('tripwire: walked past the ceiling');
    }
  };
  const list = new Proxy([] as unknown[], {
    get(target, key, receiver) {
      if (key === 'length') {
        state.lengthReads += 1;
        return state.tripped ? 0 : state.lengthReads === 1 ? first : BIG;
      }
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        count();
        return entry;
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

const revoked = (): unknown[] => {
  const revocable = Proxy.revocable([] as unknown[], {});
  revocable.revoke();
  return revocable.proxy;
};

const getterThrows = (): unknown[] => {
  const list: unknown[] = ['a', 'b'];
  Object.defineProperty(list, 1, {
    get() {
      throw new Error('index getter');
    },
  });
  return list;
};

const context = {
  environment: {
    platform: { type: 'web', version: '1' },
    runtime: { type: 'web', version: '' },
    sdk: { version: '0', type: 'javascript' },
  },
} as never;

const request = (report: Record<string, unknown>): ReportingRequest =>
  ({
    id: 'r',
    source: { type: 'code_upload' },
    report: {
      id: 'r',
      type: 'bug',
      severity: 'medium',
      labels: [],
      signatures: [],
      attributes: {},
      ...report,
    },
  }) as unknown as ReportingRequest;

describe('buildRequestJson (labels, signatures)', () => {
  it.each(['labels', 'signatures'])('%s: length read once, walked only to it', (key) => {
    const { list, state } = toctou('x');
    const told: string[] = [];
    const json = buildRequestJson(
      request({ [key]: list }),
      { ...(context as object), onError: (e: Error) => told.push(e.message) } as never,
      0,
    );
    expect(json[key as 'labels']).toEqual(['x']);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });

  it.each([
    'labels',
    'signatures',
  ])('%s that cannot be read: none sent, told, never thrown', (key) => {
    for (const make of [revoked, getterThrows]) {
      const told: string[] = [];
      const json = buildRequestJson(
        request({ [key]: make() }),
        { ...(context as object), onError: (e: Error) => told.push(e.message) } as never,
        0,
      );
      expect(json[key as 'labels']).toBeUndefined();
      expect(told.join()).toContain(`Report ${key} cannot be read: not sent`);
    }
  });
});

describe('buildReportMembers (attachments, userAttachments)', () => {
  it('attachments: length read once, walked only to it', () => {
    const { list, state } = toctou({ name: 'a.txt', data: 'x' });
    const { files } = buildReportMembers(request({ attachments: list }).report, context, []);
    expect(files.map((file) => file.filename)).toEqual(['a.txt']);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });

  it('userAttachments: length read once, walked only to it', () => {
    const { list, state } = toctou({ name: 'a', data: 'x' });
    const { files } = buildReportMembers(request({ userAttachments: list }).report, context, []);
    expect(files).toHaveLength(1);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });

  it.each([
    'attachments',
    'userAttachments',
  ])('%s that cannot be read: none, told, never thrown', (key) => {
    for (const make of [revoked, getterThrows]) {
      const told: string[] = [];
      const { files } = buildReportMembers(
        request({ [key]: make() }).report,
        { ...(context as object), onError: (e: Error) => told.push(e.message) } as never,
        [],
      );
      expect(files).toEqual([]);
      expect(told.join()).toContain('cannot be read');
    }
  });

  it('an attachment whose `data` throws AFTER its name was read is skipped and told, never sent nameless or dataless', () => {
    const entry = {
      name: 'late.txt',
      get data(): never {
        throw new Error('data getter');
      },
    };
    const told: string[] = [];
    const { files } = buildReportMembers(
      request({ attachments: [entry, { name: 'kept.txt', data: 'x' }] }).report,
      { ...(context as object), onError: (e: Error) => told.push(e.message) } as never,
      [],
    );
    expect(files.map((file) => file.filename)).toEqual(['kept.txt']);
    expect(told).toEqual([
      'Report attachment skipped: its name is not a string is not a usable, unused bundle file name',
    ]);
  });
});

describe('buildManifest (an attribute that is a list)', () => {
  it('length read once, walked only to it; one that cannot be read is left out', () => {
    const { list, state } = toctou('t');
    const manifest = buildManifest(context, 0, 1, [], {
      tags: list,
      gone: revoked(),
      bad: getterThrows(),
      kept: 'y',
    });
    expect(manifest.attrs).toEqual({ tags: ['t'], kept: 'y' });
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });
});

describe('resolveUserAttachments (the public upload path)', () => {
  it('length read once, walked only to it', () => {
    const { list, state } = toctou({ name: 'a', data: 'x' });
    expect(resolveUserAttachments(list as never, () => {})).toHaveLength(1);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });

  it('a list that cannot be read: none, told once, never thrown', () => {
    for (const make of [revoked, getterThrows]) {
      const told: string[] = [];
      expect(
        resolveUserAttachments(make() as never, (e) => told.push((e as Error).message)),
      ).toEqual([]);
      expect(told).toEqual(['Report attachments cannot be read: none were attached']);
    }
  });

  it('what is not a list: none, told once by what it is', () => {
    for (const value of ['a.txt', { name: 'a', data: 'x' }, 42]) {
      const told: string[] = [];
      expect(
        resolveUserAttachments(value as never, (e) => told.push((e as Error).message)),
      ).toEqual([]);
      expect(told).toEqual(['Report attachments is not an array: none were attached']);
    }
  });
});

describe('the recovery marker codec', () => {
  it.each([
    'attachments',
    'userAttachments',
  ])('encodeRequestForMarker: %s read once, walked only to it', (key) => {
    const { list, state } = toctou({ name: 'a', data: 'x' });
    const encoded = encodeRequestForMarker(request({ [key]: list }));
    expect((encoded.report as unknown as Record<string, unknown[]>)[key]).toEqual([
      { name: 'a', data: 'x' },
    ]);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
  });

  it('encodeRequestForMarker: a list that cannot be read is left out, never thrown', () => {
    const encoded = encodeRequestForMarker(
      request({ userAttachments: revoked(), attachments: getterThrows() }),
    );
    expect('userAttachments' in encoded.report).toBe(false);
    expect('attachments' in encoded.report).toBe(false);
  });

  it('decodeRequestFromMarker: read once, walked only to it; one that cannot be read is dropped, told', () => {
    const { list, state } = toctou({ name: 'a', data: 'x' });
    const told: string[] = [];
    const back = decodeRequestFromMarker(
      request({ userAttachments: list, attachments: revoked() }),
      (e) => told.push((e as Error).message),
    );
    expect(back.report.userAttachments).toEqual([{ name: 'a', data: 'x' }]);
    expect(back.report.attachments).toEqual([]);
    expect(state).toMatchObject({ lengthReads: 1, tripped: false });
    expect(told).toEqual(['Recovered attachments dropped: the list cannot be read']);
    const notList: string[] = [];
    decodeRequestFromMarker(request({ attachments: 'x' }), (e) =>
      notList.push((e as Error).message),
    );
    expect(notList).toEqual(['Recovered attachments dropped: not a list']);
  });
});

describe('strippedCrash (frames, suppressed links)', () => {
  it('reads each list once and walks only to it; a list that cannot be read is none, never thrown', () => {
    const frames = toctou({ trace: 'at f (a.js:1:1)' }, 2);
    const suppressed = toctou({ name: 'S', frames: [] });
    const crash = strippedCrash({
      exception: { name: 'E', frames: frames.list, suppressed: suppressed.list },
    });
    expect(crash?.exception.frames).toHaveLength(2);
    expect((crash?.exception as { suppressed?: unknown[] }).suppressed).toHaveLength(1);
    expect(frames.state).toMatchObject({ lengthReads: 1, tripped: false });
    expect(suppressed.state).toMatchObject({ lengthReads: 1, tripped: false });
    const unreadable = strippedCrash({
      exception: { name: 'E', frames: revoked(), suppressed: revoked() },
    });
    expect(unreadable?.exception).toEqual({ name: 'E', frames: [], suppressed: [] });
  });
});

describe('neutralizeRequest (detached: an async `before`)', () => {
  it('copies each list from one read of it', () => {
    const { list, state } = toctou({ name: 'a', data: 'x' });
    const produced = request({ userAttachments: list });
    const sent = neutralizeRequest(produced, requestSkeleton(produced), true);
    expect(sent.report.userAttachments).toEqual([{ name: 'a', data: 'x' }]);
    expect(state.tripped).toBe(false);
    expect(state.lengthReads).toBeLessThanOrEqual(2); // the shape check's read, then the snapshot's: never a walk of the later answer
  });
});

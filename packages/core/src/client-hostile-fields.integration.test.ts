import { severityToWire } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { asInternalClient, createClient } from './client';
import type { CrashException, CrashJson } from './crash';
import {
  createReportingRequest,
  type Report,
  type ReportAttachment,
  type ReportAttachmentInput,
  type ReportingRequest,
  type ReportingSource,
} from './reporting';

// Round 18: a systematic fuzz of the request a handler can reach. Every field of the request (and the request itself) is set to every
// hostile value (a revoked Proxy, a Proxy whose every trap throws, a list of length 2^32-1, a cycle, a throwing `toJSON`, a BigInt) by
// every path a handler has: a sync `before` (in place, or a copy), an async `before`, `after`, and a `before` that keeps the request and
// edits it later (with an `after` set, so the report's change signature reads it). Each case: no hang (the long lists are tripwires), no
// throw out of the public call, the report SENT, and `onError` told.
// Round 19: the field list is driven from the request's TYPES (`Record<keyof T, true>`, so `tsc` fails on a field nobody fuzzes), plus
// the single entries of each list. A field may also be a throwing GETTER, and a value a Proxy whose `ownKeys` throws.

const BIG = 2 ** 32 - 1;

interface Trip {
  tripped: boolean;
}

/** Hostile values, made fresh per case. A long list is a tripwire: past `ceiling` reads it throws on everything, so an unbounded walk ends. */
function hostile(trip: Trip): Array<[name: string, make: () => unknown]> {
  const revoked = (target: object) => () => {
    const revocable = Proxy.revocable(target, {});
    revocable.revoke();
    return revocable.proxy;
  };
  const fail = (): never => {
    throw new Error('hostile trap');
  };
  return [
    ['a revoked Proxy (object)', revoked({})],
    ['a revoked Proxy (list)', revoked([])],
    [
      'a Proxy whose every trap throws',
      () =>
        new Proxy(
          {},
          {
            get: fail,
            has: fail,
            ownKeys: fail,
            getOwnPropertyDescriptor: fail,
            getPrototypeOf: fail,
            set: fail,
            defineProperty: fail,
            deleteProperty: fail,
          },
        ),
    ],
    [
      'a list of length 2^32-1',
      () => {
        let reads = 0;
        const read = (): void => {
          reads += 1;
          if (reads > 200_000) {
            trip.tripped = true;
            throw new Error('tripwire: walked past the ceiling');
          }
        };
        return new Proxy([] as unknown[], {
          get(target, key, receiver) {
            if (trip.tripped) throw new Error('tripwire');
            if (key === 'length') return BIG;
            if (typeof key === 'string' && /^\d+$/.test(key)) {
              read();
              return { name: 'a', data: 'x' };
            }
            return Reflect.get(target, key, receiver);
          },
          has(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) {
              read();
              return true;
            }
            return Reflect.has(target, key);
          },
        });
      },
    ],
    [
      'a cycle',
      () => {
        const cycle: Record<string, unknown> = { a: 1 };
        cycle.self = cycle;
        return cycle;
      },
    ],
    ['a throwing toJSON', () => ({ toJSON: fail })],
    ['a BigInt', () => 10n],
    // Round 19: a plain object to every check (its prototype reads), but listing its keys throws (`Object.keys`, a spread).
    ['a Proxy whose ownKeys throws', () => new Proxy({ type: 'error' }, { ownKeys: fail })],
    // Not a value: the FIELD becomes a getter that throws (round 19). `put` turns this marker into one.
    ['a throwing getter', () => GETTER],
  ];
}

/** Marks a field to be defined as a throwing getter instead of set to a value. */
const GETTER = Symbol('a throwing getter');
const throwingGetter = {
  get(): never {
    throw new Error('hostile getter');
  },
  enumerable: true,
  configurable: true,
};
/** A one-entry list holding `value`; for {@link GETTER}, a list whose only entry is a throwing getter. */
const listOf = (value: unknown): unknown[] =>
  value === GETTER ? Object.defineProperty([undefined], 0, throwingGetter) : [value];

type Edit = (request: ReportingRequest, value: unknown) => unknown;
const put =
  (...path: string[]): Edit =>
  (request, value) => {
    let owner = request as unknown as Record<string, unknown>;
    for (const key of path.slice(0, -1)) owner = owner[key] as Record<string, unknown>;
    const key = path.at(-1) as string;
    if (value === GETTER) Object.defineProperty(owner, key, throwingGetter);
    else owner[key] = value;
    return request;
  };
/** `value` as the one entry of the list at `path` (a label, a signature, an attachment). */
const entry =
  (...path: string[]): Edit =>
  (request, value) =>
    put(...path)(request, listOf(value));
/** `value` as one field of the one attachment of the list at `path`. */
const attachmentField =
  (list: string, field: string, base: Record<string, unknown>): Edit =>
  (request, value) => {
    const one: Record<string, unknown> = { ...base };
    if (value === GETTER) Object.defineProperty(one, field, throwingGetter);
    else one[field] = value;
    return put('report', list)(request, [one]);
  };

// Every field of these types (round 19: the list was written by hand and missed some): the request, its source, its report, the
// crash and its exception, and (round 20) each attachment entry. A `Record<keyof T, true>` fails `tsc` when a field is added to one
// of THESE types and not here. Deeper shapes (a frame's fields, an attribute's value) are fuzzed as whole entries only.
const REQUEST_KEYS: Record<keyof ReportingRequest, true> = { id: true, source: true, report: true };
const SOURCE_KEYS: Record<keyof ReportingSource, true> = {
  type: true,
  mechanism: true,
  origin: true,
};
const REPORT_KEYS: Record<keyof Report, true> = {
  id: true,
  type: true,
  summary: true,
  description: true,
  email: true,
  severity: true,
  labels: true,
  attributes: true,
  signatures: true,
  crash: true,
  attachments: true,
  userAttachments: true,
};
const CRASH_KEYS: Record<keyof CrashJson, true> = {
  exception_type: true,
  ndkCrash: true,
  handled: true,
  exception: true,
  source_sdk: true,
  source_platform: true,
};
const CRASH_EXCEPTION_KEYS: Record<keyof CrashException, true> = {
  name: true,
  reason: true,
  domain: true,
  frames: true,
  cause: true,
  display_only: true,
};
// Each attachment entry's fields too (round 20: they were listed by hand, so `mimeType` / `fileName` went unfuzzed). The base is a
// whole valid entry, so only the fuzzed field is hostile.
const ATTACHMENT_KEYS: Record<keyof ReportAttachment, true> = { name: true, data: true };
const ATTACHMENT_BASE: ReportAttachment = { name: 'a.dmp', data: 'x' };
const USER_ATTACHMENT_KEYS: Record<keyof ReportAttachmentInput, true> = {
  name: true,
  data: true,
  mimeType: true,
  fileName: true,
};
const USER_ATTACHMENT_BASE: ReportAttachmentInput = {
  name: 'a',
  data: 'x',
  mimeType: 'text/plain',
  fileName: 'a.txt',
};
const keysOf = <T extends object>(keys: Record<keyof T, true>): string[] => Object.keys(keys);

/** Where the value goes; `request` is the request itself (the handler returns the value). */
const FIELDS: Array<[name: string, edit: Edit]> = [
  [
    'the request',
    (_request, value) =>
      value === GETTER
        ? Object.defineProperties({}, { source: throwingGetter, report: throwingGetter })
        : value,
  ],
  ...keysOf(REQUEST_KEYS).map((key): [string, Edit] => [`request.${key}`, put(key)]),
  ...keysOf(SOURCE_KEYS).map((key): [string, Edit] => [`source.${key}`, put('source', key)]),
  ...keysOf(REPORT_KEYS).map((key): [string, Edit] => [`report.${key}`, put('report', key)]),
  ...keysOf(CRASH_KEYS).map((key): [string, Edit] => [
    `report.crash.${key}`,
    put('report', 'crash', key),
  ]),
  ...keysOf(CRASH_EXCEPTION_KEYS).map((key): [string, Edit] => [
    `report.crash.exception.${key}`,
    put('report', 'crash', 'exception', key),
  ]),
  ['an attribute', put('report', 'attributes', 'x')],
  ['a label', entry('report', 'labels')],
  ['a signature', entry('report', 'signatures')],
  ['an attachment', entry('report', 'attachments')],
  ...keysOf(ATTACHMENT_KEYS).map((key): [string, Edit] => [
    `an attachment ${key}`,
    attachmentField('attachments', key, { ...ATTACHMENT_BASE }),
  ]),
  ['a user attachment', entry('report', 'userAttachments')],
  ...keysOf(USER_ATTACHMENT_KEYS).map((key): [string, Edit] => [
    `a user attachment ${key}`,
    attachmentField('userAttachments', key, { ...USER_ATTACHMENT_BASE }),
  ]),
  ['a frame', entry('report', 'crash', 'exception', 'frames')],
];

type Hook = 'before' | 'before (a copy)' | 'before (async)' | 'after' | 'before, edited later';
const HOOKS: Hook[] = [
  'before',
  'before (a copy)',
  'before (async)',
  'after',
  'before, edited later',
];

function setup(extra: Record<string, unknown> = {}) {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
  const client = createClient({
    ...extra,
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
    reportMarkers: { store: { put: () => {}, list: () => [], remove: () => {} }, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  let sink: ((request: ReportingRequest) => unknown) | undefined;
  client.addDetectionProvider({
    name: 'global-error',
    start: (_client, submit) => {
      sink = submit;
    },
    stop: () => {},
  });
  client.launch();
  /** A crash detector meeting `thrown` (the app's `catch (e) { logException(e); throw e }`). */
  const detectCrash = (thrown: unknown): unknown =>
    sink?.(createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' }, thrown }));
  /** The request.json of a bundle sent (the first, by default). */
  const requestJson = (index = 0): Record<string, unknown> => {
    const files = unzipSync((sent[index] as { body: Uint8Array }).body) as Record<
      string,
      Uint8Array
    >;
    return JSON.parse(strFromU8(files['request.json'] as Uint8Array));
  };
  return { client, sent, errors, requestJson, detectCrash };
}

function handlerFor(hook: Hook, edit: Edit, value: () => unknown) {
  const copyOf = (request: ReportingRequest): ReportingRequest =>
    ({
      ...request,
      report: {
        ...request.report,
        crash:
          request.report.crash === undefined
            ? undefined
            : {
                ...request.report.crash,
                exception: { ...(request.report.crash as CrashJson).exception },
              },
        attributes: { ...request.report.attributes },
      },
    }) as ReportingRequest;
  switch (hook) {
    case 'before':
      return { before: (request: ReportingRequest) => edit(request, value()) };
    case 'before (a copy)':
      return { before: (request: ReportingRequest) => edit(copyOf(request), value()) };
    case 'before (async)':
      return {
        before: async (request: ReportingRequest) => {
          await 0;
          return edit(request, value());
        },
      };
    case 'after':
      return {
        after: (request: ReportingRequest) => {
          edit(request, value());
        },
      };
    default:
      return {
        before: (request: ReportingRequest) => {
          void Promise.resolve().then(() => {
            try {
              edit(request, value());
            } catch {
              // a field the edit cannot reach any more
            }
          });
          return request;
        },
        after: () => {},
      };
  }
}

/** A field inside the crash: an upload carries none, so there is nothing to set. */
const insideCrash = (field: string): boolean =>
  field.startsWith('report.crash.') || field === 'a frame';
type Path = 'logException' | 'upload';
const PATHS: Path[] = ['logException', 'upload'];

describe('a hostile value anywhere in the request (round 18 fuzz)', () => {
  for (const path of PATHS)
    for (const hook of HOOKS) {
      describe(`${path}, ${hook}`, () => {
        const trip: Trip = { tripped: false };
        for (const [valueName] of hostile(trip)) {
          // An upload carries no crash: a field inside one is not there to set.
          it.each(
            path === 'upload' ? FIELDS.filter(([field]) => !insideCrash(field)) : FIELDS,
          )(`${valueName} as %s: no hang, no throw, sent, told`, async (field, edit) => {
            const local: Trip = { tripped: false };
            const make = hostile(local).find(([name]) => name === valueName)?.[1] as () => unknown;
            const { client, sent, errors, requestJson } = setup();
            client.setReportHandler(handlerFor(hook, edit, make) as never);
            let result: unknown;
            expect(() => {
              result =
                path === 'upload'
                  ? client.upload({ summary: 'fuzzed' })
                  : client.logException(new Error('fuzzed'));
            }).not.toThrow();
            const outcome = await (result as Promise<unknown>);
            expect(outcome, JSON.stringify(errors)).toEqual(expect.objectContaining({ ok: true }));
            expect(local.tripped).toBe(false);
            expect(sent).toHaveLength(1);
            expect(requestJson()).toEqual(expect.objectContaining({ type: expect.any(String) }));
            // The value is told (what was left out, or what the handler broke), ONCE. What nothing reads is inert, and untold:
            // - what `after` returns (or a later edit's return);
            // - a request or report id VALUE set after `before` (round 19: the client keys the report by its own id, so the value is never
            //   used: documented, not told).
            // A throwing GETTER on an id still throws when the request is read, so it is told.
            const late = hook === 'after' || hook === 'before, edited later';
            const id = field === 'request.id' || field === 'report.id';
            const getter = valueName === 'a throwing getter';
            // A source that only refuses to list its keys is a usable source (its fields read): sent as it reads, nothing to tell.
            const usable =
              hook !== 'before (async)' && // which tells, once, that it returned a promise
              field === 'request.source' &&
              valueName === 'a Proxy whose ownKeys throws';
            const inert = usable || (late && (field === 'the request' || (id && !getter)));
            expect(errors, JSON.stringify(errors)).toHaveLength(inert ? 0 : 1);
          });
        }
      });
    }
});

// The crash upgrade reads the logged report AGAIN, as the app has left it since (`before` kept it and edited it later): every field of
// it hostile, a crash detector meeting the same object must neither hang nor throw, and the crash is sent (the upgraded report, or, if
// the logged one cannot take the upgrade, the crash on its own).
describe('a hostile value in a logged report a crash then upgrades (round 18 fuzz)', () => {
  const trip: Trip = { tripped: false };
  for (const [valueName] of hostile(trip)) {
    it.each(
      FIELDS.filter(([field]) => field !== 'the request'),
    )(`${valueName} as %s: no hang, no throw, the crash sent, told at most once`, async (_field, edit) => {
      const local: Trip = { tripped: false };
      const make = hostile(local).find(([name]) => name === valueName)?.[1] as () => unknown;
      const { client, sent, errors, requestJson, detectCrash } = setup();
      let kept: ReportingRequest | undefined;
      client.setReportHandler({
        before: (request: ReportingRequest) => {
          kept = request;
          return request;
        },
      });
      const thrown = new Error('logged, edited, rethrown');
      const logged = client.logException(thrown);
      edit(kept as ReportingRequest, make());
      expect(() => detectCrash(thrown)).not.toThrow();
      await logged;
      await client.flush();
      expect(local.tripped).toBe(false);
      const types = sent.map((_bundle, index) => requestJson(index).type);
      expect(types, JSON.stringify(errors)).toContain('crash');
      expect(errors.length, JSON.stringify(errors)).toBeLessThanOrEqual(1);
    });
  }
});

/** An options object whose every read of `key` throws (the other keys read fine). */
const throwingAt = (key: string, rest: Record<string, unknown> = {}): Record<string, unknown> =>
  Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${key}`);
    },
  });
const revokedOptions = (): object => {
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  return revocable.proxy;
};
const trapsThrow = (): object => {
  const fail = (): never => {
    throw new Error('hostile trap');
  };
  return new Proxy({}, { get: fail, ownKeys: fail, getOwnPropertyDescriptor: fail, has: fail });
};

const EXCEPTION_KEYS = ['severity', 'labels', 'domain', 'skipFrames'];
const UPLOAD_KEYS = ['summary', 'description', 'severity', 'labels', 'email', 'attachments'];

describe('hostile options to a public call (round 18 item 5): never a throw, the report sent without what cannot be read, told once', () => {
  type Call = (client: ReturnType<typeof setup>['client'], options: unknown) => Promise<unknown>;
  const calls: Array<[name: string, call: Call, keys: string[]]> = [
    [
      'logException',
      (client, options) => client.logException(new Error('x'), options as never),
      EXCEPTION_KEYS,
    ],
    ['upload', (client, options) => client.upload(options as never), UPLOAD_KEYS],
    [
      'a prepared upload',
      (client, options) =>
        (client.prepareUpload() as { send: (o: unknown) => Promise<unknown> }).send(options),
      UPLOAD_KEYS,
    ],
  ];
  for (const [name, call, keys] of calls) {
    describe(name, () => {
      const method = name === 'logException' ? 'logException' : 'upload';
      const told = (named: string[]): string =>
        `${method}: ignoring options that cannot be read: ${named.map((key) => `\`${key}\``).join(', ')}`;
      // Only the PUBLIC options are named (the internal ones, `mechanism` or `trigger`, the app never wrote).
      const cases: Array<[string, () => unknown, string]> = [
        ['a revoked Proxy', revokedOptions, told(keys)],
        ['a Proxy whose every trap throws', trapsThrow, told(keys)],
        ...keys.map((key): [string, () => unknown, string] => [
          `a throwing \`${key}\` getter`,
          () => throwingAt(key, { severity: 'high' }),
          told([key]),
        ]),
      ];
      it.each(cases)('%s', async (_title, make, message) => {
        const { client, sent, errors, requestJson } = setup();
        let result: unknown;
        expect(() => {
          result = call(client, make());
        }).not.toThrow();
        await expect(result).resolves.toEqual(expect.objectContaining({ ok: true }));
        expect(sent).toHaveLength(1);
        expect(errors).toEqual([message]);
        expect(requestJson()).toEqual(expect.objectContaining({ type: expect.any(String) }));
      });
      it('reads what it can beside an unreadable option', async () => {
        const { client, requestJson } = setup();
        await call(
          client,
          throwingAt(keys.includes('summary') ? 'summary' : 'domain', {
            severity: 'blocker',
            labels: ['kept'],
          }),
        );
        expect(requestJson()).toEqual(
          expect.objectContaining({ severity: severityToWire('blocker'), labels: ['kept'] }),
        );
      });
      it('reads each option once, through the getter the app wrote', async () => {
        const { client } = setup();
        const reads: string[] = [];
        const options = {};
        for (const key of keys) {
          Object.defineProperty(options, key, {
            enumerable: true,
            get() {
              reads.push(key);
              return undefined;
            },
          });
        }
        await call(client, options);
        expect([...reads].sort()).toEqual([...keys].sort());
      });
    });
  }

  it.each([
    [
      'logException',
      (client: ReturnType<typeof setup>['client'], options: unknown) =>
        asInternalClient(client).logException(new Error('x'), options as never),
      EXCEPTION_KEYS,
    ],
    [
      'upload',
      (client: ReturnType<typeof setup>['client'], options: unknown) =>
        asInternalClient(client).upload(options as never),
      UPLOAD_KEYS,
    ],
  ])('the internal %s, handed a revoked Proxy, names only the public options', async (method, call, keys) => {
    const { client, sent, errors } = setup();
    await expect(call(client, revokedOptions())).resolves.toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([
      `${method}: ignoring options that cannot be read: ${keys.map((key) => `\`${key}\``).join(', ')}`,
    ]);
  });

  it('a failure past the claim ends in ok:false, told once, and releases the claim: the next capture of the object is reported', async () => {
    let fail = true;
    const { client, sent, errors } = setup({
      stackParser: (stack: string) => {
        if (fail) throw new Error('hostile parser');
        return [{ trace: stack, function: 'f' }];
      },
    });
    const error = new Error('once');
    let result: unknown;
    expect(() => {
      result = client.logException(error);
    }).not.toThrow();
    await expect(result).resolves.toEqual({ ok: false });
    expect(errors).toEqual(['hostile parser']);
    expect(sent).toHaveLength(0);
    fail = false;
    await expect(client.logException(error)).resolves.toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(sent).toHaveLength(1);
  });
});

// Round 18 item 6: a global attribute is checked when it is SET, as a report's own attributes are at assembly. A value an attribute
// cannot be (a cycle, a BigInt, a revoked Proxy, a throwing getter or `toJSON`) used to break EVERY later report (the manifest spread
// it raw, and its JSON.stringify threw).
describe('setAttribute with a value an attribute cannot be (round 18 item 6)', () => {
  const manifestOf = (bundle: { body: Uint8Array }): { attrs: Record<string, unknown> } => {
    const files = unzipSync(bundle.body) as Record<string, Uint8Array>;
    return JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
  };
  const SET_TOLD =
    'setAttribute: ignoring a value that is not a string, a finite number, a boolean or a list of strings (the attribute is left as it was)';
  const trip: Trip = { tripped: false };
  const values: Array<[string, () => unknown]> = [
    ...hostile(trip),
    ['NaN', () => Number.NaN],
    ['a function', () => () => 1],
    ['a symbol', () => Symbol('s')],
    ['a list holding a number', () => ['a', 1]],
    [
      'an object with a throwing getter',
      () => ({
        get boom(): never {
          throw new Error('getter');
        },
      }),
    ],
  ];
  it.each(
    values,
  )('%s: refused, told once, and every later report is sent without it', async (_name, make) => {
    const { client, sent, errors } = setup();
    client.setAttribute('kept', 'yes');
    client.setAttribute('bad', 'before');
    expect(() => client.setAttribute('bad', make() as never)).not.toThrow();
    expect(errors).toEqual([SET_TOLD]);
    expect(client.getAttribute('bad')).toBe('before'); // left as it was
    await expect(client.logException(new Error('first'))).resolves.toEqual({ ok: true });
    await expect(client.upload({ summary: 'second' })).resolves.toEqual({ ok: true });
    expect(sent).toHaveLength(2);
    for (const bundle of sent) {
      expect(manifestOf(bundle).attrs).toEqual({ kept: 'yes', bad: 'before' });
    }
    expect(errors).toHaveLength(1);
  });

  it.each(
    values.filter(([name]) => !['a function', 'a symbol', 'NaN'].includes(name)),
  )('a request context attribute that is %s: the report is sent without it, told once', async (_name, make) => {
    const context = { contextId: 'ctx', attributes: { tenant: 'acme', bad: make() } };
    const { client, sent, errors } = setup({ contextProvider: { getCurrent: () => context } });
    await expect(client.logException(new Error('in a request'))).resolves.toEqual({ ok: true });
    await expect(client.logException(new Error('again'))).resolves.toEqual({ ok: true });
    expect(sent).toHaveLength(2);
    for (const bundle of sent) expect(manifestOf(bundle).attrs).toEqual({ tenant: 'acme' });
    expect(errors).toEqual([
      'Request context attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 2',
      'Request context attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 2',
    ]); // once per report
  });

  it('a key that is not a string is refused and told', () => {
    const { client, errors } = setup();
    expect(() => client.setAttribute(7 as never, 'v')).not.toThrow();
    expect(errors).toEqual(['setAttribute: ignoring an attribute whose key is not a string']);
    expect(client.getAllAttributes()).toEqual({});
  });

  it('a list is kept as a copy: what the app does to its list later is not what the reports carry', async () => {
    const { client, sent } = setup();
    const roles = ['admin'];
    client.setAttribute('roles', roles);
    roles.push(7 as never);
    expect(client.getAttribute('roles')).toEqual(['admin']);
    await client.logException(new Error('later'));
    expect(manifestOf(sent[0] as { body: Uint8Array }).attrs).toEqual({ roles: ['admin'] });
  });

  // Round 21: a 50 MB string value made EVERY manifest.json 50 MB. The Android bound (`BugseeAttributes`
  // CUSTOM_ATTRIBUTE_MAX_LENGTH_LIMIT): a value is at most 1,024 characters, a list's entries counted together; a longer one is
  // refused (Android's `put` returns false), told, the attribute left as it was. Never cut: a cut value is a different value.
  const LONG_TOLD =
    'setAttribute: ignoring a value longer than 1024 characters (the attribute is left as it was)';
  it.each([
    ['a 50 MB string', () => 's'.repeat(50 * 1024 * 1024)],
    ['a string of 1,025 characters', () => 's'.repeat(1025)],
    ['a list of 1,025 characters in all', () => ['a'.repeat(600), 'b'.repeat(425)]],
  ])('%s is refused, told, the attribute left as it was; no manifest carries it', async (_name, make) => {
    const { client, sent, errors } = setup();
    client.setAttribute('big', 'before');
    client.setAttribute('big', make() as never);
    expect(errors).toEqual([LONG_TOLD]);
    expect(client.getAttribute('big')).toBe('before');
    await client.logException(new Error('later'));
    expect(manifestOf(sent[0] as { body: Uint8Array }).attrs).toEqual({ big: 'before' });
  });

  it('a request context attribute or a report attribute over 1,024 characters is left out, told by count', async () => {
    const context = {
      contextId: 'ctx',
      attributes: { tenant: 'acme', huge: 'h'.repeat(5_000_000), list: ['x'.repeat(1025)] },
    };
    const { client, sent, errors } = setup({ contextProvider: { getCurrent: () => context } });
    client.setReportHandler({
      before: (request) => {
        request.report.attributes.own = 'o'.repeat(1025);
        request.report.attributes.fine = 'f'.repeat(1024);
        return request;
      },
    });
    await expect(client.logException(new Error('in a request'))).resolves.toEqual({ ok: true });
    const manifest = manifestOf(sent[0] as { body: Uint8Array });
    expect(manifest.attrs).toEqual({ tenant: 'acme', fine: 'f'.repeat(1024) });
    expect(JSON.stringify(manifest).length).toBeLessThan(5_000);
    expect(errors).toEqual([
      'Request context attributes left out (longer than 1024 characters): 2 of 3',
      // the report now holds the context's valid `tenant` too (merged in before `before`)
      'Report attributes left out (longer than 1024 characters): 1 of 3',
    ]);
  });

  it.each([
    ['a string of exactly 1,024 characters', 's'.repeat(1024)],
    ['a list of exactly 1,024 characters in all', ['a'.repeat(1000), 'b'.repeat(24)]],
    ['a string', 's'],
    ['a finite number', 1.5],
    ['a boolean', false],
    ['a list of strings', ['a', 'b']],
    ['an empty list', []],
  ])('%s is set as given', (_name, value) => {
    const { client, errors } = setup();
    client.setAttribute('k', value as never);
    expect(client.getAttribute('k')).toEqual(value);
    expect(errors).toEqual([]);
  });
});

// Round 19, item 4: `neutralizeRequest` listed an attachment entry's keys (`Object.keys`) and spread the source (`{ ...source }`)
// unguarded. A Proxy whose `ownKeys` throws passes every shape check, so an ASYNC `before` (the request is detached) that left one
// threw there, and the client's last-resort catch replaced the WHOLE report with the minimal one; a sync `before` sent it in full.
// Now only that entry (or the source's own copy) is dropped, and the full report is sent the same way on both paths.
describe('a Proxy whose ownKeys throws, left by a sync or an async `before` (round 19)', () => {
  const keysThrow = (target: object): object =>
    new Proxy(target, {
      ownKeys: () => {
        throw new Error('ownKeys');
      },
    });
  const edits: Array<[name: string, edit: (request: ReportingRequest) => void]> = [
    [
      'an attachment entry',
      (request) => {
        (request.report as { attachments?: unknown }).attachments = [
          keysThrow({ name: 'bad.dmp', data: 'x' }),
          { name: 'good.dmp', data: 'y' },
        ];
      },
    ],
    [
      'the source',
      (request) => {
        (request as { source: unknown }).source = keysThrow({
          type: 'crash',
          mechanism: 'handled',
        });
      },
    ],
  ];
  for (const [name, edit] of edits)
    for (const mode of ['sync', 'async'] as const)
      it(`${name}, ${mode}: the FULL report is sent`, async () => {
        const { client, sent, errors, requestJson } = setup();
        client.setReportHandler({
          before:
            mode === 'sync'
              ? (request: ReportingRequest) => {
                  edit(request);
                  return request;
                }
              : async (request: ReportingRequest) => {
                  edit(request);
                  return request;
                },
        } as never);
        const outcome = await client.logException(new Error('the full summary'));
        expect(outcome).toEqual(expect.objectContaining({ ok: true }));
        expect(sent).toHaveLength(1);
        const json = requestJson();
        expect(json.summary).toBe('the full summary'); // the minimal report's is the bare name
        // The source: a sync `before` sends the Proxy as it reads (its "handled" is not a wire mechanism: told, fixed); an async one
        // sends a detached copy, and one that cannot be copied is the source the SDK built (never the handler's, never lost).
        const promised =
          'ReportHandler.before returned a promise: the report was sent without waiting for it, as the request stood when before returned';
        const proxySourceSync = name === 'the source' && mode === 'sync';
        expect({ source: json.source, errors }).toEqual({
          source: { type: proxySourceSync ? 'crash' : 'error', mechanism: 'programmatic' },
          errors:
            mode === 'async'
              ? [promised]
              : proxySourceSync
                ? ['Report source mechanism "handled" is not a mechanism: sent as "programmatic"']
                : [],
        });
        if (name === 'an attachment entry') {
          const files = unzipSync((sent[0] as { body: Uint8Array }).body);
          expect(strFromU8(files['good.dmp'] as Uint8Array)).toBe('y');
          // Sync: the entry is sent as it reads (its fields read fine). Async: the detached copy cannot list its keys, so that ENTRY
          // alone is dropped (the rest of the report is not).
          if (mode === 'sync') expect(strFromU8(files['bad.dmp'] as Uint8Array)).toBe('x');
          else expect(Object.keys(files)).not.toContain('bad.dmp');
        }
      });
});

// Round 19, item 8 (a): the crash upgrade copies the logged report's lists once (`listCopy`). A list it cannot keep (too long) and
// a value that is not a list must each reach assembly as what they are, so assembly sends the list EMPTY and tells it: an upgrade
// that quietly turned either into `[]` would send the same bytes but tell nothing.
describe('the crash upgrade, with a logged report list it cannot keep (round 19)', () => {
  it.each<[string, () => unknown]>([
    ['a list longer than 1,000', () => Array.from({ length: 1_001 }, () => 'l')],
    ['not a list', () => 5],
  ])('labels %s: the crash is sent with no labels, told', async (_name, make) => {
    const { client, sent, errors, requestJson, detectCrash } = setup();
    let kept: ReportingRequest | undefined;
    client.setReportHandler({
      before: (request: ReportingRequest) => {
        kept = request;
        return request;
      },
    });
    const thrown = new Error('logged, then crashed');
    const logged = client.logException(thrown);
    (kept as unknown as { report: { labels: unknown } }).report.labels = make();
    detectCrash(thrown);
    await logged;
    await client.flush();
    expect(sent).toHaveLength(1);
    const json = requestJson();
    expect(json.type).toBe('crash');
    expect(json.labels).toBeUndefined(); // request.json carries no empty label list
    expect(errors, JSON.stringify(errors)).toHaveLength(1);
    expect(errors[0]).toMatch(/labels/);
  });
});

// Round 19, item 8 (b): `before` returned a revoked Proxy after editing the request in place. What is sent is the request as its
// in-place edits left it, in FULL (the copy check must not throw: `Array.isArray` on a revoked Proxy throws, and the last-resort
// catch then sent the minimal report).
describe('a `before` that edits in place and returns a revoked Proxy (round 19)', () => {
  it('sends the request as edited, in full, told once', async () => {
    const { client, sent, errors, requestJson } = setup();
    client.setReportHandler({
      before: (request: ReportingRequest) => {
        (request.report as { summary?: string }).summary = 'edited in place';
        (request.report as { labels: string[] }).labels = ['kept-label'];
        const revocable = Proxy.revocable({}, {});
        revocable.revoke();
        return revocable.proxy as never;
      },
    });
    const outcome = await client.logException(new Error('original'));
    expect(outcome).toEqual(expect.objectContaining({ ok: true }));
    expect(sent).toHaveLength(1);
    const json = requestJson();
    expect(json.summary).toBe('edited in place');
    expect(json.labels).toEqual(['kept-label']);
    expect(errors).toHaveLength(1);
  });
});

// Round 19, item 10: the public wrapper hands the client an object that INHERITS the app's options (so the wire keys can be blanked
// without reading anything). A getter that reads a `#private` field then ran with the wrapper as `this`, threw, and the option was told
// as "cannot be read". The app's options are read with the app's object as `this`.
describe('options whose getters read #private fields (round 19)', () => {
  class UploadOptions {
    #summary = 'from a private field';
    get summary(): string {
      return this.#summary;
    }
  }
  class ExceptionOptions {
    #labels = ['private-label'];
    get labels(): string[] {
      return this.#labels;
    }
  }

  it('upload reads them as the app wrote them, nothing told', async () => {
    const { client, sent, errors, requestJson } = setup();
    await client.upload(new UploadOptions() as never);
    expect(sent).toHaveLength(1);
    expect(requestJson().summary).toBe('from a private field');
    expect(errors).toEqual([]);
  });

  it('logException reads them as the app wrote them, nothing told', async () => {
    const { client, sent, errors, requestJson } = setup();
    await client.logException(new Error('x'), new ExceptionOptions() as never);
    expect(sent).toHaveLength(1);
    expect(requestJson().labels).toEqual(['private-label']);
    expect(errors).toEqual([]);
  });

  it('a getter that really throws is still told, naming it', async () => {
    const { client, errors } = setup();
    const options = Object.defineProperty({}, 'summary', {
      get(): never {
        throw new Error('nope');
      },
    });
    await client.upload(options as never);
    expect(errors).toEqual(['upload: ignoring options that cannot be read: `summary`']);
  });
});

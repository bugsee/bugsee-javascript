import { BugseeOption } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import { createOptionsContainer } from './options';

// Round 19, item 7: every public Client method, every argument position, every hostile value. A public call never throws into the
// host and never rejects; what cannot be used is dropped or coerced and told; and what reaches a capture file still satisfies the
// collector contract (a log entry always has a string message and a numeric level, a user event a string name).

const fail = (): never => {
  throw new Error('hostile');
};

function hostile(): Array<[name: string, make: () => unknown]> {
  let flips = 0;
  return [
    ['null', () => null],
    ['undefined', () => undefined],
    [
      'a revoked Proxy',
      () => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
      },
    ],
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
          },
        ),
    ],
    [
      'an object with throwing getters',
      () =>
        Object.defineProperties(
          {},
          { message: { get: fail, enumerable: true }, timestamp: { get: fail, enumerable: true } },
        ),
    ],
    ['a Symbol', () => Symbol('s')],
    ['a BigInt', () => 10n],
    ['NaN', () => Number.NaN],
    [
      'a sparse list',
      () => {
        const sparse: unknown[] = [];
        sparse[2] = 1;
        return sparse;
      },
    ],
    [
      'a value that flips each time it is read',
      () => ({
        [Symbol.toPrimitive]: () => (flips++ % 2 === 0 ? 'info' : Symbol('flip')),
        toString: () => (flips++ % 2 === 0 ? 'x' : fail()),
      }),
    ],
    [
      'a cycle',
      () => {
        const c: Record<string, unknown> = {};
        c.self = c;
        return c;
      },
    ],
    ['a throwing toJSON', () => ({ toJSON: fail })],
  ];
}

function setup(options: Record<string, unknown> = {}) {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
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
    launchOptions: createOptionsContainer({ [BugseeOption.CaptureBreadcrumbs]: true, ...options }),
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
  client.launch();
  const member = (name: string): unknown => {
    const files = unzipSync((sent[0] as { body: Uint8Array }).body);
    const file = files[name];
    return file === undefined ? undefined : JSON.parse(strFromU8(file));
  };
  return { client, sent, errors, member };
}

type Client = ReturnType<typeof setup>['client'];
/** Every public method and the argument positions a host can get wrong. `v` is the hostile value. */
const CALLS: Array<[name: string, call: (client: Client, v: unknown) => unknown]> = [
  ['log(message)', (c, v) => c.log(v as never)],
  ['log(_, level)', (c, v) => c.log('m', v as never)],
  ['log(_, _, timestamp)', (c, v) => c.log('m', 'info', v as never)],
  ['addBreadcrumb(breadcrumb)', (c, v) => c.addBreadcrumb(v as never)],
  ['addBreadcrumb({ message })', (c, v) => c.addBreadcrumb({ message: v } as never)],
  [
    'addBreadcrumb({ timestamp })',
    (c, v) => c.addBreadcrumb({ message: 'm', timestamp: v } as never),
  ],
  ['event(name)', (c, v) => c.event(v as never)],
  ['event(_, params)', (c, v) => c.event('e', v as never)],
  ['trace(name)', (c, v) => c.trace(v as never, 1)],
  ['trace(_, value)', (c, v) => c.trace('t', v)],
  ['setAttribute(key)', (c, v) => c.setAttribute(v as never, 'x')],
  ['setAttribute(_, value)', (c, v) => c.setAttribute('k', v as never)],
  ['getAttribute(key)', (c, v) => c.getAttribute(v as never)],
  ['clearAttribute(key)', (c, v) => c.clearAttribute(v as never)],
  ['setUserIdentifier(id)', (c, v) => c.setUserIdentifier(v as never)],
  ['setRoute(route)', (c, v) => c.setRoute(v as never)],
  ['setView(view)', (c, v) => c.setView(v as never)],
  ['setReportHandler(handler)', (c, v) => c.setReportHandler(v as never)],
  ['setLogEventFilter(filter)', (c, v) => c.setLogEventFilter(v as never)],
  ['setBreadcrumbFilter(filter)', (c, v) => c.setBreadcrumbFilter(v as never)],
  ['setNetworkEventFilter(filter)', (c, v) => c.setNetworkEventFilter(v as never)],
  ['setSpanFilter(filter)', (c, v) => c.setSpanFilter(v as never)],
  ['flush(timeout)', (c, v) => c.flush(v as never)],
];

describe('every public Client method with a hostile argument (round 19)', () => {
  for (const [valueName, make] of hostile())
    it.each(
      CALLS,
    )(`%s = ${valueName}: no throw, no rejection; a report still sent, its capture files on contract`, async (_name, call) => {
      const { client, sent, errors, member } = setup();
      let result: unknown;
      expect(() => {
        result = call(client, make());
      }).not.toThrow();
      await expect(Promise.resolve(result).then(() => 'settled')).resolves.toBe('settled');
      // Then the app keeps going: a log, a breadcrumb, an event and a report.
      client.log('after');
      client.addBreadcrumb({ message: 'after' });
      client.event('after');
      const outcome = await client.logException(new Error('still reported'));
      expect(outcome, JSON.stringify(errors)).toEqual(expect.objectContaining({ ok: true }));
      expect(sent).toHaveLength(1);
      const logs = (member('logs.json') ?? []) as Array<Record<string, unknown>>;
      for (const entry of logs) {
        expect(typeof entry.message, JSON.stringify(entry)).toBe('string');
        expect(typeof entry.level, JSON.stringify(entry)).toBe('number');
        expect(Number.isFinite(entry.timestamp), JSON.stringify(entry)).toBe(true);
      }
      expect(logs.map((e) => e.message)).toContain('after');
      const events = (member('events.user.json') ?? []) as Array<Record<string, unknown>>;
      for (const entry of events) expect(typeof entry.name, JSON.stringify(entry)).toBe('string');
      expect(events.map((e) => e.name)).toContain('after');
      const traces = (member('traces.user.json') ?? []) as Array<Record<string, unknown>>;
      for (const entry of traces) expect(typeof entry.name, JSON.stringify(entry)).toBe('string');
      expect(errors.length, JSON.stringify(errors)).toBeLessThanOrEqual(1);
    });

  it.each(hostile())('stop(%s): no throw, settles, told at most once', async (_name, make) => {
    const { client, errors } = setup();
    let result: unknown;
    expect(() => {
      result = client.stop(make() as never);
    }).not.toThrow();
    await expect(result).resolves.toEqual(expect.any(Boolean));
    expect(errors.length, JSON.stringify(errors)).toBeLessThanOrEqual(1);
  });
});

// The exact handling, pinned (round 19): what is coerced, what is dropped, and the one message each call tells.
describe('public Client methods: what a hostile argument becomes (round 19)', () => {
  const revoked = (): unknown => {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
  };
  const logs = (member: (name: string) => unknown) =>
    (member('logs.json') ?? []) as Array<Record<string, unknown>>;

  it('log: a Symbol message is logged as its text; a message that cannot be text is not logged, told', async () => {
    const { client, errors, member } = setup();
    client.log(Symbol('sym') as never);
    client.log(revoked() as never);
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => e.message)).toEqual(['Symbol(sym)']);
    expect(errors).toEqual(['log: the message cannot be turned into text (not logged)']);
  });

  it('log: a message that answers differently each read is read once', async () => {
    const { client, member } = setup();
    let reads = 0;
    client.log({ toString: () => `read ${++reads}` } as never);
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => e.message)).toEqual(['read 1']);
  });

  it('log: a level that is not one is logged at info (3), told; a valid number or name is kept', async () => {
    const { client, errors, member } = setup();
    client.log('a', revoked() as never);
    client.log('b', 1 as never);
    client.log('c', ' Warning ' as never);
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => [e.message, e.level])).toEqual([
      ['a', 3],
      ['b', 1],
      ['c', 2],
    ]);
    expect(errors).toEqual(['log: the level is not a log level (logged at info)']);
  });

  it('log: a filter sees a valid numeric level as passed, a name normalised, a bad level as info', async () => {
    const { client } = setup();
    const seen: unknown[] = [];
    client.setLogEventFilter(((entry: { level: unknown }) => {
      seen.push(entry.level);
      return entry;
    }) as never);
    client.log('a', 2 as never);
    client.log('b', ' Warning ' as never);
    client.log('c', revoked() as never);
    expect(seen).toEqual([2, 'warning', 'info']);
  });

  it('log: a timestamp that is not finite is the current time, told; two problems are told in ONE message', async () => {
    const { client, errors, member } = setup();
    client.log('a', 'info', Number.NaN);
    client.log('b', Symbol('lvl') as never, Number.POSITIVE_INFINITY);
    await client.logException(new Error('r'));
    for (const entry of logs(member)) expect(Number.isFinite(entry.timestamp)).toBe(true);
    expect(errors).toEqual([
      'log: the timestamp is not a finite number (the current time is used)',
      'log: the level is not a log level (logged at info); the timestamp is not a finite number (the current time is used)',
    ]);
  });

  it('log: below the threshold nothing is logged; a bad level is still told, then judged as info', async () => {
    const { client, errors, member } = setup({ [BugseeOption.CaptureLogsLevel]: 'warning' });
    client.log('quiet', 'verbose');
    client.log('bad level', revoked() as never); // info: below warning
    client.log('loud', 'error');
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => e.message)).toEqual(['loud']);
    expect(errors).toEqual(['log: the level is not a log level (logged at info)']);
  });

  it('log: a filter that returns what is not a log entry drops it, told; one that returns an entry is kept on the wire', async () => {
    const { client, errors, member } = setup();
    client.setLogEventFilter(((entry: { message: string }) =>
      entry.message === 'bad'
        ? { ...entry, message: 5 }
        : entry.message === 'text'
          ? 'just text'
          : entry.message === 'no time'
            ? { ...entry, timestamp: Number.NaN }
            : { ...entry, level: 'error' }) as never);
    client.log('bad');
    client.log('text');
    client.log('no time');
    client.log('good');
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => [e.message, e.level])).toEqual([['good', 1]]);
    expect(errors).toEqual([
      'log filter returned what is not a log entry: dropped',
      'log filter returned what is not a log entry: dropped',
      'log filter returned what is not a log entry: dropped',
    ]);
  });

  it('addBreadcrumb: what is not a readable object is ignored, told; a bad timestamp is the current time', async () => {
    const { client, errors, member } = setup();
    client.addBreadcrumb(null as never);
    client.addBreadcrumb({ message: 'kept', timestamp: Number.NaN } as never);
    await client.logException(new Error('r'));
    const crumbs = (member('breadcrumbs') ?? []) as Array<Record<string, unknown>>;
    expect(crumbs.map((c) => c.message)).toEqual(['kept']);
    expect(Number.isFinite(crumbs[0]?.timestamp)).toBe(true);
    expect(errors).toEqual(['addBreadcrumb: ignoring a breadcrumb that is not a readable object']);
  });

  it('addBreadcrumb: a filter that returns what is not a breadcrumb drops it, told', async () => {
    const { client, errors, member } = setup();
    client.setBreadcrumbFilter((() => ({ message: 'x', timestamp: 'later' })) as never);
    client.addBreadcrumb({ message: 'm' });
    await client.logException(new Error('r'));
    expect(member('breadcrumbs') ?? []).toEqual([]);
    expect(errors).toEqual(['breadcrumb filter returned what is not a breadcrumb: dropped']);
  });

  it('event / trace: a name that is not a string is ignored, told', async () => {
    const { client, errors } = setup();
    client.event(5 as never);
    client.trace(null as never, 1);
    expect(errors).toEqual([
      'event: ignoring an event whose name is not a string',
      'trace: ignoring a trace whose name is not a string',
    ]);
  });

  it('a filter setter refuses what is not a function, told, and keeps the filter it had; null and undefined clear it', async () => {
    const { client, errors, member } = setup();
    client.setLogEventFilter(() => null); // drops everything
    client.setLogEventFilter(5 as never);
    client.log('dropped');
    client.setLogEventFilter(undefined as never);
    client.log('kept');
    client.setBreadcrumbFilter('x' as never);
    client.setNetworkEventFilter({} as never);
    client.setSpanFilter(1n as never);
    await client.logException(new Error('r'));
    expect(logs(member).map((e) => e.message)).toEqual(['kept']);
    expect(errors).toEqual([
      'setLogEventFilter: ignoring a filter that is not a function or null (the filter is left as it was)',
      'setBreadcrumbFilter: ignoring a filter that is not a function or null (the filter is left as it was)',
      'setNetworkEventFilter: ignoring a filter that is not a function or null (the filter is left as it was)',
      'setSpanFilter: ignoring a filter that is not a function or null (the filter is left as it was)',
    ]);
  });

  it('setReportHandler: a non-object is refused, told; an unreadable handler is told ONCE and reports are sent without it', async () => {
    const { client, errors, sent } = setup();
    client.setReportHandler(5 as never);
    client.setReportHandler(revoked() as never);
    await client.logException(new Error('one'));
    await client.logException(new Error('two'));
    expect(sent).toHaveLength(2);
    expect(errors).toEqual([
      'setReportHandler: ignoring a handler that is not an object (the handler is left as it was)',
      "ReportHandler cannot be read (Cannot perform 'get' on a proxy that has been revoked): reports are sent without it",
    ]);
  });

  it('setReportHandler: a FUNCTION carrying hooks is a handler (its hooks run), not refused', async () => {
    const { client, errors, sent } = setup();
    const handler = Object.assign(() => undefined, { before: () => null }); // vetoes every report
    client.setReportHandler(handler as never);
    await client.logException(new Error('vetoed'));
    expect(sent).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  it('setReportHandler: a hook that is not a function is ignored, told once', async () => {
    const { client, errors, sent } = setup();
    client.setReportHandler({ before: 'nope' } as never);
    await client.logException(new Error('one'));
    await client.logException(new Error('two'));
    expect(sent).toHaveLength(2);
    expect(errors).toEqual(['ReportHandler.before is not a function: it is ignored']);
  });

  it('flush / stop: a timeout that is not a finite number is none, told', async () => {
    const { client, errors } = setup();
    await expect(client.flush(Symbol('t') as never)).resolves.toBe(true);
    await expect(client.stop(Number.NaN)).resolves.toBe(true);
    expect(errors).toEqual([
      'flush: ignoring a timeout that is not a finite number (no timeout is applied)',
      'stop: ignoring a timeout that is not a finite number (no timeout is applied)',
    ]);
  });
});

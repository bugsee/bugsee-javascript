import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FLUSH_REGISTRATIONS_KEY,
  flushPendingRegistrations,
  gateRegistration,
  hasEnvironmentWritten,
  noteEnvironmentWritten,
  resetBuildLineupsForTests,
} from './build-lineup';

afterEach(() => resetBuildLineupsForTests());

const register = (result = 'registered') => vi.fn(async () => result);

describe('gateRegistration', () => {
  it('registers a build whose role is unknown (webpack, esbuild, rollup, plain Vite) exactly as before', async () => {
    const run = register();
    expect(await gateRegistration('k', undefined, run)).toBe('registered');
    expect(await gateRegistration('k', undefined, run)).toBe('registered');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('always registers a client output, even a second one in another lineup', async () => {
    const a = register('a');
    const b = register('b');
    expect(await gateRegistration('one', 'client', a)).toBe('a');
    expect(await gateRegistration('two', 'client', b)).toBe('b');
  });

  it('skips a server output once a client output of the same lineup registered', async () => {
    const client = register();
    const server = register();
    await gateRegistration('k', 'client', client);
    expect(await gateRegistration('k', 'server', server)).toBeUndefined();
    expect(server).not.toHaveBeenCalled();
    await flushPendingRegistrations();
    expect(server).not.toHaveBeenCalled();
  });

  it('holds a server output that finishes first, and drops it when the client output arrives', async () => {
    const server = register('server');
    const client = register('client');
    expect(await gateRegistration('k', 'server', server)).toBeUndefined();
    expect(server).not.toHaveBeenCalled();
    expect(await gateRegistration('k', 'client', client)).toBe('client');
    await flushPendingRegistrations();
    expect(server).not.toHaveBeenCalled();
    expect(client).toHaveBeenCalledTimes(1);
  });

  it('registers a held server output at the end when no client output ever came (server-only build)', async () => {
    const server = register('server');
    await gateRegistration('k', 'server', server);
    await flushPendingRegistrations();
    expect(server).toHaveBeenCalledTimes(1);
    // flushed once: a second flush has nothing left
    await flushPendingRegistrations();
    expect(server).toHaveBeenCalledTimes(1);
  });

  it('registers only the LAST of several server outputs of one lineup (Astro: prerender, then ssr)', async () => {
    const first = register('first');
    const second = register('second');
    await gateRegistration('k', 'server', first);
    await gateRegistration('k', 'server', second);
    await flushPendingRegistrations();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('keeps lineups apart: a client of one does not silence the server of another', async () => {
    const other = register('other');
    await gateRegistration('one', 'client', register());
    await gateRegistration('two', 'server', other);
    await flushPendingRegistrations();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('flushes by itself when the process runs out of work (beforeExit)', async () => {
    const server = register('server');
    const once = vi.spyOn(process, 'once');
    await gateRegistration('k', 'server', server);
    await gateRegistration('j', 'server', register());
    // one listener however many outputs are held
    expect(once.mock.calls.filter(([event]) => event === 'beforeExit')).toHaveLength(1);
    const listener = once.mock.calls.find(
      ([event]) => event === 'beforeExit',
    )?.[1] as () => unknown;
    await listener();
    expect(server).toHaveBeenCalledTimes(1);
    // re-armed: a server output held after that flush gets a listener of its own
    await gateRegistration('later', 'server', register());
    expect(once.mock.calls.filter(([event]) => event === 'beforeExit')).toHaveLength(2);
    once.mockRestore();
  });

  it('propagates a failure of the held registration to whoever flushes (failOnError)', async () => {
    await gateRegistration('k', 'server', async () => {
      throw new Error('boom');
    });
    await expect(flushPendingRegistrations()).rejects.toThrow('boom');
  });

  it('one failing held registration does not drop the others; the first failure is rethrown after all were tried', async () => {
    const other = register('other');
    await gateRegistration('a', 'server', async () => {
      throw new Error('first');
    });
    await gateRegistration('b', 'server', async () => {
      throw new Error('second');
    });
    await gateRegistration('c', 'server', other);
    await expect(flushPendingRegistrations()).rejects.toThrow('first');
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('a failure at beforeExit is reported and fails the exit code instead of an unhandled rejection', async () => {
    const once = vi.spyOn(process, 'once');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = process.exitCode;
    await gateRegistration('k', 'server', async () => {
      throw new Error('boom');
    });
    const listener = once.mock.calls.find(([event]) => event === 'beforeExit')?.[1] as () => void;
    listener();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('boom'));
    process.exitCode = code;
    once.mockRestore();
    error.mockRestore();
  });

  it('reset removes the exit listener it installed', async () => {
    const before = process.listenerCount('beforeExit');
    await gateRegistration('k', 'server', register());
    expect(process.listenerCount('beforeExit')).toBe(before + 1);
    resetBuildLineupsForTests();
    expect(process.listenerCount('beforeExit')).toBe(before);
  });

  it('a held output with debug-ids replaces a held output with none, in either order; of two with ids the last is kept', async () => {
    for (const order of [
      [true, false],
      [false, true],
    ]) {
      resetBuildLineupsForTests();
      const empty = register('empty');
      const full = register('full');
      for (const isEmpty of order) {
        await gateRegistration('k', 'server', isEmpty ? empty : full, isEmpty);
      }
      await flushPendingRegistrations();
      expect(full, order.join()).toHaveBeenCalledTimes(1);
      expect(empty, order.join()).not.toHaveBeenCalled();
    }
    const first = register('first');
    const second = register('second');
    await gateRegistration('j', 'server', first, false);
    await gateRegistration('j', 'server', second, false);
    await flushPendingRegistrations();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('registers at most one client output per lineup (a service worker built after the client)', async () => {
    const first = register('first');
    const second = register('second');
    expect(await gateRegistration('k', 'client', first)).toBe('first');
    expect(await gateRegistration('k', 'client', second)).toBeUndefined();
    expect(second).not.toHaveBeenCalled();
  });

  it('an empty client output registers the waiting server output at once instead of itself', async () => {
    const server = register('server');
    const client = register('client');
    await gateRegistration('k', 'server', server, false);
    expect(await gateRegistration('k', 'client', client, true)).toBe('server');
    expect(client).not.toHaveBeenCalled();
    await flushPendingRegistrations();
    expect(server).toHaveBeenCalledTimes(1);
  });

  it('an empty client output registers itself when the waiting server output is empty too, or nothing waits', async () => {
    const client = register('client');
    expect(await gateRegistration('a', 'client', client, true)).toBe('client');
    const emptyServer = register('s');
    await gateRegistration('b', 'server', emptyServer, true);
    expect(await gateRegistration('b', 'client', register('c2'), true)).toBe('c2');
  });

  it('an output with none is still registered when nothing else is held (a static site without scripts)', async () => {
    const only = register('only');
    await gateRegistration('k', 'server', only, true);
    await flushPendingRegistrations();
    expect(only).toHaveBeenCalledTimes(1);
  });

  it('flushes only the held outputs a builder owns, leaving the others held', async () => {
    const mine = {};
    const a = register('a');
    const b = register('b');
    await gateRegistration('a', 'server', a, false, mine);
    await gateRegistration('b', 'server', b, false, {});
    await flushPendingRegistrations((owner) => owner === mine);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    await flushPendingRegistrations();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('remembers written environments process-wide', () => {
    const env = {};
    expect(hasEnvironmentWritten(env)).toBe(false);
    noteEnvironmentWritten(env);
    expect(hasEnvironmentWritten(env)).toBe(true);
  });

  it('warns, synchronously at exit, about held registrations a process.exit() skipped', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const once = vi.spyOn(process, 'once');
    try {
      await gateRegistration('k', 'server', register());
      await gateRegistration('j', 'server', register());
      expect(once.mock.calls.filter(([event]) => event === 'exit')).toHaveLength(1); // one listener
      const listener = once.mock.calls.find(([event]) => event === 'exit')?.[1] as () => void;
      listener();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('2 build registration(s)'));
      error.mockClear();
      await flushPendingRegistrations();
      listener(); // everything was registered: nothing to say
      expect(error).not.toHaveBeenCalled();
    } finally {
      once.mockRestore();
      error.mockRestore();
    }
  });

  it('reset removes the exit warning listener too', async () => {
    const before = process.listenerCount('exit');
    await gateRegistration('k', 'server', register());
    expect(process.listenerCount('exit')).toBe(before + 1);
    resetBuildLineupsForTests();
    expect(process.listenerCount('exit')).toBe(before);
  });

  it('publishes the flush on a registered global symbol for a host that cannot import this package', async () => {
    expect(FLUSH_REGISTRATIONS_KEY).toBe(Symbol.for('bugsee.bundlerPlugin.flushRegistrations'));
    const server = register('server');
    await gateRegistration('k', 'server', server);
    const flush = (globalThis as Record<symbol, unknown>)[
      FLUSH_REGISTRATIONS_KEY
    ] as () => Promise<void>;
    await flush();
    expect(server).toHaveBeenCalledTimes(1);
    resetBuildLineupsForTests();
    expect((globalThis as Record<symbol, unknown>)[FLUSH_REGISTRATIONS_KEY]).toBeUndefined();
  });

  it('a flush claims the lineup: a client output that arrives afterwards does not make a second record', async () => {
    const server = register('server');
    const client = register('client');
    await gateRegistration('k', 'server', server);
    await flushPendingRegistrations();
    await gateRegistration('k', 'client', client);
    expect(server).toHaveBeenCalledTimes(1);
    expect(client).not.toHaveBeenCalled();
  });

  it('a client output that claims a lineup while the flush awaits another registration wins: no second record', async () => {
    const clientB = register('clientB');
    const serverB = register('serverB');
    let release: () => void = () => undefined;
    await gateRegistration(
      'a',
      'server',
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }) as never,
    );
    await gateRegistration('b', 'server', serverB);
    const flushing = flushPendingRegistrations();
    await gateRegistration('b', 'client', clientB);
    release();
    await flushing;
    expect(clientB).toHaveBeenCalledTimes(1);
    expect(serverB).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushPendingRegistrations,
  gateRegistration,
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

  it('registers only the first of several server outputs of one lineup', async () => {
    const first = register('first');
    const second = register('second');
    await gateRegistration('k', 'server', first);
    await gateRegistration('k', 'server', second);
    await flushPendingRegistrations();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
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
    await gateRegistration('b', 'server', other);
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
});

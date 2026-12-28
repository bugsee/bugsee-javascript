import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { findElectronErrorListener, installMainErrorDialog } from './main-error-dialog';

// The built-in listener's source, as `String(listener)` gives it on real Electron binaries.
const ELECTRON_33 =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: it is Electron's source, template and all
  'function(e){process.listenerCount("uncaughtException")>1||t.resolve().then((()=>__webpack_require__("./lib/browser/api/exports/electron.ts"))).then((({dialog:t})=>{const o="Uncaught Exception:\\n"+(e.stack?e.stack:`${e.name}: ${e.message}`);t.showErrorBox("A JavaScript error occurred in the main process",o)}))}';
const ELECTRON_45 =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: it is Electron's source, template and all
  'function(e){process.listenerCount(`uncaughtException`)>1||o.resolve().then(()=>{let{dialog:t}=q(),n=`Uncaught Exception:\\n`+(e.stack?e.stack:`${e.name}: ${e.message}`);t.showErrorBox(`A JavaScript error occurred in the main process`,n)})}';

/** A process with a stand-in for Electron's listener: the same decision on the same global call, a recorded dialog. */
function mainProcess(onShow: (proc: EventEmitter) => void = () => {}) {
  const proc = new EventEmitter();
  const shown: unknown[] = [];
  // biome-ignore lint/complexity/useArrowFunction: Electron's is a function of one argument
  const electrons = function (error: unknown) {
    if (proc.listenerCount('uncaughtException') > 1) return;
    shown.push(error);
    onShow(proc);
  };
  // What `String()` says is how it is recognised.
  electrons.toString = () => ELECTRON_45;
  Object.defineProperty(electrons, 'name', { value: '' });
  proc.on('uncaughtException', electrons);
  return { proc, shown, electrons };
}

function client() {
  let release = (): void => {};
  let fail = (): void => {};
  const flushed = new Promise<boolean>((resolve, reject) => {
    release = () => resolve(true);
    fail = () => reject(new Error('flush failed'));
  });
  return { flush: vi.fn(() => flushed), release, fail };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Stands for what `@bugsee/node` adds. */
function sdkListens(proc: EventEmitter): Array<() => void> {
  const added = [() => {}, () => {}];
  for (const listener of added) proc.on('uncaughtException', listener);
  return added;
}

/** As Node raises one: the monitor first, then the listeners. */
function raise(proc: EventEmitter, error: unknown): void {
  proc.emit('uncaughtExceptionMonitor', error);
  proc.emit('uncaughtException', error);
}

function installed(onShow?: (proc: EventEmitter) => void) {
  const main = mainProcess(onShow);
  const sdk = client();
  const found = findElectronErrorListener(main.proc);
  const sdkListeners = sdkListens(main.proc);
  const uninstall = installMainErrorDialog({
    proc: main.proc,
    listener: found as (error: unknown) => void,
    sdkListeners,
    client: sdk,
    timeoutMs: 1234,
  });
  return { ...main, sdk, uninstall };
}

describe('findElectronErrorListener', () => {
  const listening = (source: string, params = 1, name = ''): EventEmitter => {
    const proc = new EventEmitter();
    const listener = params === 1 ? (_a: unknown) => {} : (_a: unknown, _b: unknown) => {};
    listener.toString = () => source;
    Object.defineProperty(listener, 'name', { value: name });
    proc.on('uncaughtException', listener);
    return proc;
  };

  it.each([
    ['33', ELECTRON_33],
    ['45', ELECTRON_45],
  ])('knows the listener of Electron %s', (_version, source) => {
    const proc = listening(source);
    expect(findElectronErrorListener(proc)).toBe(proc.listeners('uncaughtException')[0]);
  });

  it.each([
    ['another title', ELECTRON_45.replace('in the main process', 'somewhere'), 1, ''],
    ['no dialog', ELECTRON_45.replace('showErrorBox', 'log'), 1, ''],
    ['no count of the listeners', ELECTRON_45.replace('listenerCount', 'listeners'), 1, ''],
    ['another number of arguments', ELECTRON_45, 2, ''],
    ['a name', ELECTRON_45, 1, 'onError'],
  ])('takes a listener with %s for the app’s own', (_label, source, params, name) => {
    expect(findElectronErrorListener(listening(source, params, name))).toBeUndefined();
  });

  it('finds nothing on a process without listeners, and never throws', () => {
    expect(findElectronErrorListener(new EventEmitter())).toBeUndefined();
    expect(findElectronErrorListener({})).toBeUndefined();
    const hostile = {
      listeners: () => {
        throw new Error('no');
      },
    };
    expect(findElectronErrorListener(hostile)).toBeUndefined();
  });
});

describe('installMainErrorDialog', () => {
  it('has Electron show its dialog, once, after the report is flushed', async () => {
    const { proc, shown, sdk } = installed();
    const error = new Error('boom');
    raise(proc, error);
    await settle();
    expect(sdk.flush).toHaveBeenCalledWith(1234);
    expect(shown).toEqual([]);
    sdk.release();
    await settle();
    expect(shown).toEqual([error]);
  });

  it('shows it when the flush fails too', async () => {
    const { proc, shown, sdk } = installed();
    raise(proc, 'thrown');
    sdk.fail();
    await settle();
    expect(shown).toEqual(['thrown']);
  });

  it('leaves the process counting its listeners as before', async () => {
    const { proc, sdk } = installed();
    const count = proc.listenerCount('uncaughtException');
    raise(proc, new Error('boom'));
    sdk.release();
    await settle();
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
    expect(proc.listenerCount('uncaughtException')).toBe(count);
  });

  it('puts back a listenerCount the app had put on the process', async () => {
    const { proc, sdk, shown } = installed();
    const real = proc.listenerCount.bind(proc);
    const apps = vi.fn(real);
    proc.listenerCount = apps;
    raise(proc, new Error('boom'));
    sdk.release();
    await settle();
    expect(shown).toHaveLength(1);
    expect(proc.listenerCount).toBe(apps);
  });

  it('answers only for this event while Electron’s listener runs', async () => {
    let other = 0;
    const { proc, sdk } = installed((main) => {
      other = main.listenerCount('other');
    });
    proc.on('other', () => {});
    proc.on('other', () => {});
    raise(proc, new Error('boom'));
    sdk.release();
    await settle();
    expect(other).toBe(2);
  });

  it('reports a listener that throws, and restores the process', async () => {
    const failure = new Error('dialog failed');
    const { proc } = mainProcess();
    const flush = client();
    const listener = (): void => {
      // as Electron's: quiet while others listen
      if (proc.listenerCount('uncaughtException') > 1) return;
      throw failure;
    };
    proc.removeAllListeners('uncaughtException');
    proc.on('uncaughtException', listener);
    const sdkListeners = sdkListens(proc);
    const onError = vi.fn();
    installMainErrorDialog({ proc, listener, sdkListeners, client: flush, timeoutMs: 1, onError });
    raise(proc, new Error('boom'));
    flush.release();
    await settle();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
  });

  it.each([
    ['the app listens too', (proc: EventEmitter) => proc.on('uncaughtException', () => {})],
    ['the app listens once', (proc: EventEmitter) => proc.once('uncaughtException', () => {})],
  ])('shows nothing when %s', async (_label, add) => {
    const { proc, shown, sdk } = installed();
    add(proc);
    raise(proc, new Error('boom'));
    sdk.release();
    await settle();
    expect(shown).toEqual([]);
    expect(sdk.flush).not.toHaveBeenCalled();
  });

  it('shows nothing when Electron’s listener is gone and the app’s is the only one', async () => {
    const { proc, shown, sdk, electrons } = installed();
    proc.off('uncaughtException', electrons);
    proc.on('uncaughtException', () => {});
    raise(proc, new Error('boom'));
    await settle();
    expect(shown).toEqual([]);
    expect(sdk.flush).not.toHaveBeenCalled();
  });

  it('shows nothing once the application has removed Electron’s listener', async () => {
    const { proc, shown, sdk, electrons } = installed();
    proc.off('uncaughtException', electrons);
    raise(proc, new Error('boom'));
    sdk.release();
    await settle();
    expect(shown).toEqual([]);
    expect(sdk.flush).not.toHaveBeenCalled();
  });

  it('flushes only after the listeners have filed the report', async () => {
    const { proc, sdk } = installed();
    const order: string[] = [];
    sdk.flush.mockImplementation(() => {
      order.push('flush');
      return Promise.resolve(true);
    });
    proc.on('uncaughtExceptionMonitor', () => order.push('monitor'));
    proc.emit('uncaughtExceptionMonitor', new Error('boom'));
    order.push('listeners');
    await settle();
    expect(order).toEqual(['monitor', 'listeners', 'flush']);
  });

  it('adds nothing to what listens for the exception, and is gone after uninstall', async () => {
    const { proc, sdk, uninstall } = installed();
    expect(proc.listenerCount('uncaughtException')).toBe(3);
    uninstall();
    expect(proc.listenerCount('uncaughtExceptionMonitor')).toBe(0);
    raise(proc, new Error('boom'));
    await settle();
    expect(sdk.flush).not.toHaveBeenCalled();
  });
});

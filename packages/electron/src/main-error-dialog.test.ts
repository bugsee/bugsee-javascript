import { EventEmitter } from 'node:events';
import type { EventLoopWatchdog, EventLoopWatchdogDeps } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDialogTime,
  findElectronErrorListener,
  installMainErrorDialog,
  watchdogOutsideDialog,
} from './main-error-dialog';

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

/** Stands for what `@bugsee/node` adds. */
function sdkListens(proc: EventEmitter, filed: unknown[] = []): Array<(error: unknown) => void> {
  const added = [(error: unknown) => void filed.push(error), () => {}];
  for (const listener of added) proc.on('uncaughtException', listener);
  return added;
}

function raise(proc: EventEmitter, error: unknown): void {
  proc.emit('uncaughtException', error);
}

function installed(onShow?: (proc: EventEmitter) => void) {
  const filed: unknown[] = [];
  const main = mainProcess(onShow);
  const found = findElectronErrorListener(main.proc);
  const sdkListeners = sdkListens(main.proc, filed);
  const onError = vi.fn();
  const uninstall = installMainErrorDialog({
    proc: main.proc,
    listener: found as (error: unknown) => void,
    sdkListeners,
    onError,
  });
  return { ...main, filed, sdkListeners, uninstall, onError };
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
  // Electron's listener shows the dialog from a microtask, which the SDK's listeners are ahead of.
  it('has Electron show its dialog, after the SDK has the exception', async () => {
    const proc = new EventEmitter();
    const order: string[] = [];
    const listener = (): void => {
      if (proc.listenerCount('uncaughtException') > 1) return;
      queueMicrotask(() => order.push('dialog'));
    };
    proc.on('uncaughtException', listener);
    const filing = (): void => void order.push('report filed');
    proc.on('uncaughtException', filing);
    installMainErrorDialog({ proc, listener, sdkListeners: [filing] });
    raise(proc, new Error('boom'));
    await Promise.resolve();
    expect(order).toEqual(['report filed', 'dialog']);
  });

  it('shows one for each exception', () => {
    const { proc, shown } = installed();
    raise(proc, 'a');
    raise(proc, 'b');
    raise(proc, 'b');
    expect(shown).toEqual(['a', 'b', 'b']);
  });

  // Electron counts when its listener runs, so whatever ran before it and left is not counted.
  it.each([
    [
      'a `once` listener put first has run and gone',
      (proc: EventEmitter) => void proc.prependOnceListener('uncaughtException', () => {}),
      ['boom'],
    ],
    [
      'a `once` listener added later is still to run',
      (proc: EventEmitter) => void proc.once('uncaughtException', () => {}),
      [],
    ],
    [
      'the app listens too',
      (proc: EventEmitter) => void proc.on('uncaughtException', () => {}),
      [],
    ],
    [
      'node:domain has added its own',
      (proc: EventEmitter) =>
        void proc.on('uncaughtException', function domainUncaughtExceptionClear() {}),
      ['boom'],
    ],
  ])('counts as Electron does when %s', (_label, add, expected) => {
    const { proc, shown } = installed();
    add(proc);
    raise(proc, 'boom');
    expect(shown).toEqual(expected);
  });

  it('answers one only to the question Electron’s listener asks, and only once', () => {
    const answers: number[] = [];
    const { proc } = installed((main) => {
      answers.push(main.listenerCount('uncaughtException'), main.listenerCount('other'));
    });
    proc.on('other', () => {});
    proc.on('other', () => {});
    raise(proc, new Error('boom'));
    // asked again after its own question: the true count again (Electron's, two of the SDK's, ours)
    expect(answers).toEqual([4, 2]);
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
  });

  it.each([
    ['another event', (main: EventEmitter) => main.listenerCount('other'), 1],
    [
      'a question about one listener',
      (main: EventEmitter) => main.listenerCount('uncaughtException', () => {}),
      0,
    ],
    [
      'another emitter',
      (main: EventEmitter) => {
        const other = new EventEmitter();
        other.on('uncaughtException', () => {});
        other.on('uncaughtException', () => {});
        return main.listenerCount.call(other, 'uncaughtException');
      },
      2,
    ],
  ])('lets %s through while it waits for that question', (_label, ask, expected) => {
    const proc = new EventEmitter();
    let answered: number | undefined;
    const listener = (): void => {
      answered ??= ask(proc);
    };
    proc.on('uncaughtException', listener);
    proc.on('other', () => {});
    installMainErrorDialog({ proc, listener, sdkListeners: [] });
    for (const added of proc.listeners('uncaughtException').slice(0, 1)) added(new Error('boom'));
    expect(answered).toBe(expected);
    // nobody asked the question, so it is taken back
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
  });

  it.each([
    ['is frozen', (proc: EventEmitter) => void Object.preventExtensions(proc)],
    [
      'has a listenerCount of someone’s own',
      (proc: EventEmitter) => {
        proc.listenerCount = EventEmitter.prototype.listenerCount;
      },
    ],
  ])('leaves a process that %s alone: no dialog', (_label, change) => {
    const { proc, shown, onError } = installed();
    change(proc);
    const own = Object.getOwnPropertyDescriptor(proc, 'listenerCount');
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(proc, 'listenerCount')).toEqual(own);
  });

  it('reports a listener that throws, and restores the process', () => {
    const proc = new EventEmitter();
    const failure = new Error('dialog failed');
    const listener = (): void => {
      if (proc.listenerCount('other') === 0) throw failure;
    };
    proc.on('uncaughtException', listener);
    const onError = vi.fn();
    installMainErrorDialog({ proc, listener, sdkListeners: [], onError });
    for (const added of proc.listeners('uncaughtException').slice(0, 1)) added(new Error('boom'));
    expect(onError).toHaveBeenCalledWith(failure);
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
  });

  it('shows it once when the SDK’s own listeners have gone without a stop', () => {
    const { proc, shown, sdkListeners } = installed();
    for (const listener of sdkListeners) proc.off('uncaughtException', listener);
    raise(proc, 'boom');
    expect(shown).toEqual(['boom']);
  });

  it('steps aside once the application has removed Electron’s listener', async () => {
    const { proc, shown, electrons } = installed();
    proc.off('uncaughtException', electrons);
    await Promise.resolve();
    expect(proc.listenerCount('uncaughtException')).toBe(2);
    expect(proc.listenerCount('removeListener')).toBe(0);
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
  });

  it('shows none for an exception raised right after Electron’s listener was removed', () => {
    const { proc, shown, electrons } = installed();
    proc.off('uncaughtException', electrons);
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
  });

  it.each<[string, (proc: EventEmitter) => void]>([
    ['of the event', (proc) => proc.removeAllListeners('uncaughtException')],
    ['of the process', (proc) => proc.removeAllListeners()],
  ])('lets the application remove all listeners %s', async (_label, removeAll) => {
    const { proc, shown } = installed();
    // another listener ahead of ours, as `node:domain`'s is: node then walks the live array while it removes
    proc.prependListener('uncaughtException', () => {});
    expect(() => removeAll(proc)).not.toThrow();
    expect(proc.listenerCount('uncaughtException')).toBe(0);
    await Promise.resolve();
    expect(proc.listenerCount('removeListener')).toBe(0);
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
  });

  it('stays when the application removes all listeners and adds them back', async () => {
    const { proc, shown } = installed();
    const saved = proc.listeners('uncaughtException') as Array<() => void>;
    proc.removeAllListeners('uncaughtException');
    for (const listener of saved) proc.on('uncaughtException', listener);
    await Promise.resolve();
    raise(proc, 'boom');
    expect(shown).toEqual(['boom']);
  });

  it('reports a process that will not let ours go after Electron’s was removed', async () => {
    const { proc, electrons, onError } = installed();
    const failure = new Error('no');
    proc.off('uncaughtException', electrons);
    proc.off = () => {
      throw failure;
    };
    await Promise.resolve();
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('leaves the dialog to Electron’s listener when removed during the exception’s own emit', () => {
    const { proc, shown, uninstall, sdkListeners } = installed();
    proc.prependOnceListener('uncaughtException', () => {
      for (const listener of sdkListeners) proc.off('uncaughtException', listener as () => void);
      uninstall();
    });
    raise(proc, 'boom');
    expect(shown).toEqual(['boom']);
  });

  it('stays when another listener, or another event’s, is removed', () => {
    const { proc, shown, electrons, sdkListeners } = installed();
    proc.on('other', electrons);
    proc.off('other', electrons);
    proc.off('uncaughtException', sdkListeners[1] as () => void);
    raise(proc, 'boom');
    expect(shown).toEqual(['boom']);
  });

  it('leaves nothing behind after uninstall', () => {
    const { proc, uninstall } = installed();
    uninstall();
    expect(proc.listenerCount('uncaughtException')).toBe(3);
    expect(proc.listenerCount('removeListener')).toBe(0);
  });
});

describe('the dialog’s time and hang detection', () => {
  /** A clock by hand, and no timer ever comes due: only microtasks run, as they do around Electron's dialog. */
  function time() {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const dialog = createDialogTime();
    const drain = async () => {
      for (let i = 0; i < 40; i++) await null;
    };
    return { dialog, at: (ms: number) => vi.setSystemTime(ms), drain };
  }
  afterEach(() => {
    vi.useRealTimers();
  });

  it('covers nothing before any dialog', () => {
    const { dialog } = time();
    expect(dialog.covers(0, 1_000_000)).toBe(false);
  });

  /** Electron's listener: the dialog comes from a promise chain. */
  function electronOpens(hops: number, during: () => void): void {
    let chain = Promise.resolve();
    for (let i = 1; i < hops; i++) chain = chain.then(() => {});
    void chain.then(during);
  }

  it.each([
    1, 2, 5,
  ])('is open for a dialog %i promise steps away, and closed right after it, with no timer run', async (hops) => {
    const { dialog, at, drain } = time();
    const seen: boolean[] = [];
    dialog.opens();
    electronOpens(hops, () => {
      at(900_000);
      seen.push(dialog.covers(9_500, 13_000), dialog.covers(9_500, 900_000));
    });
    await drain();
    // a stall measured at 13_000, after the dialog came up at 10_000, and one measured as late as 900_000
    expect(seen).toEqual([true, true]);
    expect(dialog.covers(900_000, 904_000)).toBe(false);
  });

  it('keeps a hang the application runs between the exception and the dialog', async () => {
    const { dialog, at, drain } = time();
    dialog.opens();
    // a timer due with the throwing one runs before any microtask does
    at(16_000);
    expect(dialog.covers(10_000, 15_500)).toBe(false);
    await drain();
    expect(dialog.covers(10_000, 15_500)).toBe(false);
    expect(dialog.covers(10_000, 16_000)).toBe(false);
  });

  it('keeps a stall that begins once the dialog is closed, and drops what was measured in it', async () => {
    const { dialog, at, drain } = time();
    dialog.opens();
    electronOpens(2, () => at(60_000));
    await drain();
    expect(dialog.covers(60_000, 64_000)).toBe(false);
    // a report the watchdog made during the dialog, delivered only now
    expect(dialog.covers(9_500, 59_000)).toBe(true);
  });

  it('remembers each of several dialogs', async () => {
    const { dialog, at, drain } = time();
    dialog.opens();
    electronOpens(1, () => at(20_000));
    await drain();
    at(30_000);
    dialog.opens();
    electronOpens(1, () => at(40_000));
    await drain();
    expect(dialog.covers(9_500, 19_000)).toBe(true);
    expect(dialog.covers(29_500, 39_000)).toBe(true);
    expect(dialog.covers(22_000, 28_000)).toBe(false);
    expect(dialog.covers(41_000, 45_000)).toBe(false);
  });

  it('keeps the latest 16 closed dialogs, and the open one with them', async () => {
    const { dialog, at, drain } = time();
    /** Dialog `n` is up from `n * 1000 + 10_000`; its stall is measured 500 ms in. */
    const covered = (n: number) => dialog.covers(n * 1000 + 9_900, n * 1000 + 10_500);
    const show = async (n: number, during: () => void = () => {}) => {
      at(n * 1000 + 10_000);
      dialog.opens();
      electronOpens(1, () => {
        during();
        at(n * 1000 + 10_800);
      });
      await drain();
    };
    for (let n = 0; n < 16; n++) await show(n);
    expect(covered(0)).toBe(true);
    const whileOpen: boolean[] = [];
    await show(16, () => whileOpen.push(covered(0), covered(16)));
    expect(whileOpen).toEqual([true, true]); // nothing goes while a dialog is up
    expect([covered(0), covered(1), covered(16)]).toEqual([false, true, true]);
    for (let n = 17; n < 40; n++) await show(n);
    expect([covered(23), covered(24), covered(39)]).toEqual([false, true, true]);
  });

  it('hands the watchdog’s hangs on, except those of the dialog', async () => {
    const { dialog, drain } = time();
    const onHang = vi.fn();
    const made = {} as EventLoopWatchdog;
    let deps: EventLoopWatchdogDeps | undefined;
    const create = watchdogOutsideDialog(dialog, (given) => {
      deps = given;
      return made;
    });
    const thresholds = { fairMs: 1, mediumMs: 2, severeMs: 3 };
    expect(create({ thresholds, onHang, heartbeatIntervalMs: 7 })).toBe(made);
    expect(deps).toMatchObject({ thresholds, heartbeatIntervalMs: 7 });
    dialog.opens();
    electronOpens(1, () => {});
    await drain();
    deps?.onHang('fair', 3_000, 7_900); // measured at 10_900, in the dialog
    deps?.onHang('medium', 5_000, 4_000); // measured at 9_000, before it
    expect(onHang.mock.calls).toEqual([['medium', 5_000, 4_000]]);
  });

  it('beats the heartbeat as the dialog closes, so that a hang right after it is its own', async () => {
    const { dialog, at, drain } = time();
    let beats: BigInt64Array | undefined;
    let cleared: unknown;
    const onHang = vi.fn();
    let receive: ((message: { durationMs: number; at: number }) => void) | undefined;
    const watchdog = watchdogOutsideDialog(dialog)({
      thresholds: { fairMs: 3000, mediumMs: 5000, severeMs: 10_000 },
      onHang,
      // a heartbeat that never comes due by itself
      scheduler: {
        setInterval: () => 'handle',
        clearInterval: (handle) => {
          cleared = handle;
        },
      },
      workerFactory: (sab) => {
        beats = new BigInt64Array(sab);
        return {
          on: (_event: 'message', listener: typeof receive) => {
            receive = listener;
          },
          terminate: () => {},
          unref: () => {},
        } as never;
      },
    });
    watchdog.start();
    dialog.opens();
    electronOpens(2, () => at(70_000));
    expect(beats?.[0]).toBe(10_000n);
    await drain();
    expect(beats?.[0]).toBe(70_000n);
    // the application blocks right away: the watchdog measures from that beat, and it is reported
    receive?.({ durationMs: 3_000, at: 73_000 });
    expect(onHang).toHaveBeenCalledExactlyOnceWith('fair', 3_000, 70_000);
    watchdog.stop();
    expect(cleared).toBe('handle');
  });

  it('makes node’s own watchdog when the application gives none', () => {
    const { dialog } = time();
    const watchdog = watchdogOutsideDialog(dialog)({
      thresholds: { fairMs: 3000, mediumMs: 5000, severeMs: 10_000 },
      onHang: () => {},
    });
    expect(watchdog.start).toBeTypeOf('function');
    expect(watchdog.stop).toBeTypeOf('function');
  });

  it.each<[string, (proc: EventEmitter) => void, number]>([
    ['as the dialog is about to show', () => {}, 1],
    [
      'not when the application handles the exception',
      (p) => p.on('uncaughtException', () => {}),
      0,
    ],
    ['not where no dialog can be shown', (p) => Object.preventExtensions(p), 0],
  ])('is told %s', (_label, arrange, times) => {
    const order: string[] = [];
    const { proc, electrons } = mainProcess(() => order.push('dialog'));
    const sdks = sdkListens(proc);
    installMainErrorDialog({
      proc,
      listener: electrons,
      sdkListeners: sdks,
      showing: () => order.push('showing'),
    });
    arrange(proc);
    raise(proc, new Error('boom'));
    expect(order).toEqual(times === 1 ? ['showing', 'dialog'] : []);
  });
});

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

  it('steps aside once the application has removed Electron’s listener', () => {
    const { proc, shown, electrons } = installed();
    proc.off('uncaughtException', electrons);
    expect(proc.listenerCount('uncaughtException')).toBe(2);
    expect(proc.listenerCount('removeListener')).toBe(0);
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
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

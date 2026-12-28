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

/** As Node raises one: the monitor first, then the listeners. */
function raise(proc: EventEmitter, error: unknown): void {
  proc.emit('uncaughtExceptionMonitor', error);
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
  it('has Electron show its dialog at once, after the SDK has the exception', () => {
    let filedByThen: unknown[] = [];
    const { proc, shown, filed } = installed(() => {
      filedByThen = [...filed];
    });
    const error = new Error('boom');
    raise(proc, error);
    expect(shown).toEqual([error]);
    expect(filedByThen).toEqual([error]);
  });

  it('shows one for each exception', () => {
    const { proc, shown } = installed();
    raise(proc, 'a');
    raise(proc, 'b');
    raise(proc, 'b');
    expect(shown).toEqual(['a', 'b', 'b']);
  });

  // Electron does this when the application's entry fails to load: no monitor event.
  it('shows it for an exception emitted by hand', () => {
    const { proc, shown } = installed();
    proc.emit('uncaughtException', 'by hand');
    expect(shown).toEqual(['by hand']);
  });

  it('does not take the listeners of another exception’s monitor event for this one’s', () => {
    const { proc, shown } = installed();
    const app = (): void => {};
    proc.on('uncaughtException', app);
    proc.emit('uncaughtExceptionMonitor', 'taken by a capture callback');
    proc.off('uncaughtException', app);
    proc.emit('uncaughtException', 'by hand');
    expect(shown).toEqual(['by hand']);
  });

  it('uses the listeners of a monitor event once', () => {
    const { proc, shown } = installed();
    const app = (): void => {};
    proc.on('uncaughtException', app);
    raise(proc, 'same');
    proc.off('uncaughtException', app);
    proc.emit('uncaughtException', 'same');
    expect(shown).toEqual(['same']);
  });

  it('counts a `once` listener that ran before ours', () => {
    const { proc, shown } = installed();
    proc.prependOnceListener('uncaughtException', () => {});
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
  });

  it('adds no dialog where only the monitor fires (a capture callback or a domain has the exception)', () => {
    const { proc, shown } = installed();
    proc.emit('uncaughtExceptionMonitor', new Error('handled'));
    expect(shown).toEqual([]);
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
    for (const added of proc.listeners('uncaughtException').slice(1)) added(new Error('boom'));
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
    for (const added of proc.listeners('uncaughtException').slice(1)) added(new Error('boom'));
    expect(onError).toHaveBeenCalledWith(failure);
    expect(Object.hasOwn(proc, 'listenerCount')).toBe(false);
  });

  it.each([
    ['the app listens too', (proc: EventEmitter) => void proc.on('uncaughtException', () => {})],
    ['the app listens once', (proc: EventEmitter) => void proc.once('uncaughtException', () => {})],
  ])('shows nothing when %s', (_label, add) => {
    const { proc, shown } = installed();
    add(proc);
    raise(proc, new Error('boom'));
    expect(shown).toEqual([]);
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
    expect(proc.listenerCount('uncaughtExceptionMonitor')).toBe(0);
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
    expect(proc.listenerCount('uncaughtExceptionMonitor')).toBe(0);
    expect(proc.listenerCount('removeListener')).toBe(0);
  });
});

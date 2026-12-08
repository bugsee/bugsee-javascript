import { buildCrashJson, type CrashJson, parseV8Stack } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { PATCH_PROVOKES, type PatchProbeGlobal, probeRecorderPatches } from './patch-probe';

const refusal = (name: string): Error => {
  const error = new Error(`refused: ${name}`);
  error.name = name;
  return error;
};

// A realm whose CSSOM / DOM methods and setters refuse exactly as the engine's do, recording each call (receiver kind, arguments).
function fakeRealm(options: { readyState?: string; rrwebAdopted?: boolean } = {}) {
  const calls: Array<[string, string, unknown[]]> = [];
  const illegal = (): TypeError => new TypeError('Illegal invocation');
  class FakeSheet {
    readonly cssRules: unknown[] = [];
    insertRule(rule: string): number {
      calls.push(['CSSStyleSheet.insertRule', 'constructed', [rule]]);
      if (rule === '}') throw refusal('SyntaxError');
      this.cssRules.push(new FakeGroupingRule());
      return 0;
    }
    deleteRule(index: number): void {
      calls.push(['CSSStyleSheet.deleteRule', 'constructed', [index]]);
      throw refusal('IndexSizeError');
    }
    replaceSync(text: string): void {
      const legal = this instanceof FakeSheet;
      calls.push(['CSSStyleSheet.replaceSync', legal ? 'constructed' : 'illegal', [text]]);
      if (!legal) throw illegal();
    }
    replace(text: string): Promise<unknown> {
      const legal = this instanceof FakeSheet;
      calls.push(['CSSStyleSheet.replace', legal ? 'constructed' : 'illegal', [text]]);
      // WebIDL: a promise-returning operation REJECTS for a receiver of the wrong kind, with an error created at the call.
      return legal ? Promise.resolve(this) : Promise.reject(illegal());
    }
  }
  class FakeGroupingRule {
    insertRule(rule: string): number {
      calls.push(['CSSGroupingRule.insertRule', 'media', [rule]]);
      throw refusal('SyntaxError');
    }
    deleteRule(index: number): void {
      calls.push(['CSSGroupingRule.deleteRule', 'media', [index]]);
      throw refusal('IndexSizeError');
    }
  }
  // An element class whose `properties` have setters that refuse any receiver not of the class (as the engine's accessors do).
  const elementClass = (name: string, properties: string[]) => {
    const Cls = class {};
    for (const property of properties) {
      Object.defineProperty(Cls.prototype, property, {
        configurable: true,
        get: () => undefined,
        set(this: unknown, value: unknown) {
          const legal = this instanceof Cls;
          calls.push([`${name}.${property}`, legal ? name : 'illegal', [value]]);
          if (!legal) throw illegal();
        },
      });
    }
    return Cls;
  };
  const computed = {
    setProperty: (...args: unknown[]) => {
      calls.push(['CSSStyleDeclaration.setProperty', 'computed', args]);
      throw refusal('NoModificationAllowedError');
    },
    removeProperty: (...args: unknown[]) => {
      calls.push(['CSSStyleDeclaration.removeProperty', 'computed', args]);
      throw refusal('NoModificationAllowedError');
    },
  };
  const documentElement = { tagName: 'HTML' };
  const created: string[] = [];
  const document: Record<string, unknown> = {
    documentElement,
    readyState: options.readyState ?? 'complete',
    createElement: (tag: string) => {
      created.push(tag);
      return {
        tagName: tag,
        attachShadow: (init: unknown) => {
          calls.push(['Element.attachShadow', tag, [init]]);
          throw refusal('NotSupportedError');
        },
      };
    },
  };
  if (options.rrwebAdopted !== false) {
    // rrweb defines it on the observed document ITSELF once its first snapshot was taken.
    Object.defineProperty(document, 'adoptedStyleSheets', {
      configurable: true,
      get: () => [],
      set(this: unknown, value: unknown) {
        const legal = this === document;
        calls.push(['Document.adoptedStyleSheets', legal ? 'document' : 'illegal', [value]]);
        if (!legal) throw illegal();
      },
    });
  }
  const getComputedStyle = vi.fn((element: unknown) => {
    expect(element).toBe(documentElement);
    return computed;
  });
  const listeners: Array<[string, () => void, unknown]> = [];
  const removed: Array<[string, () => void]> = [];
  const timers: Array<{ id: number; run: () => void; ms: number; cleared: boolean }> = [];
  const g = {
    removeEventListener: (type: string, listener: () => void) => {
      removed.push([type, listener]);
    },
    setTimeout: (run: () => void, ms: number) => {
      const timer = { id: timers.length + 1, run, ms, cleared: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: (id: number) => {
      const timer = timers.find((t) => t.id === id);
      if (timer !== undefined) timer.cleared = true;
    },
    document,
    CSSStyleSheet: FakeSheet,
    getComputedStyle,
    HTMLInputElement: elementClass('HTMLInputElement', ['value', 'checked']),
    HTMLSelectElement: elementClass('HTMLSelectElement', ['value', 'selectedIndex']),
    HTMLTextAreaElement: elementClass('HTMLTextAreaElement', ['value']),
    HTMLOptionElement: elementClass('HTMLOptionElement', ['selected']),
    addEventListener: (type: string, listener: () => void, opts: unknown) => {
      listeners.push([type, listener, opts]);
    },
  } as unknown as PatchProbeGlobal;
  return { g, calls, created, listeners, removed, timers, document };
}

/** Runs each provoke as `markSdkPatch` does, collecting what it threw (or rejected with). */
async function provoked(g: PatchProbeGlobal): Promise<string[]> {
  const outcomes: Array<Promise<string>> = [];
  probeRecorderPatches(g, (provoke) => {
    try {
      const result = provoke();
      outcomes.push(
        typeof (result as { then?: unknown } | undefined)?.then === 'function'
          ? (result as Promise<unknown>).then(
              () => 'resolved',
              (e: Error) => `rejected ${e.name}`,
            )
          : Promise.resolve('returned'),
      );
    } catch (error) {
      outcomes.push(Promise.resolve(`threw ${(error as Error).name}`));
    }
  });
  return Promise.all(outcomes);
}

describe('probeRecorderPatches: each patched method, provoked once with a call its native method refuses', () => {
  it('lists every patch rrweb puts on a method or setter the application calls', () => {
    expect(PATCH_PROVOKES.map(([name]) => name)).toEqual([
      'Element.attachShadow',
      'CSSStyleSheet.insertRule',
      'CSSStyleSheet.deleteRule',
      'CSSStyleSheet.replaceSync',
      'CSSStyleSheet.replace',
      'CSSGroupingRule.insertRule',
      'CSSGroupingRule.deleteRule',
      'CSSStyleDeclaration.setProperty',
      'CSSStyleDeclaration.removeProperty',
      'HTMLInputElement.value',
      'HTMLInputElement.checked',
      'HTMLSelectElement.value',
      'HTMLSelectElement.selectedIndex',
      'HTMLTextAreaElement.value',
      'HTMLOptionElement.selected',
      'Document.adoptedStyleSheets',
    ]);
  });

  it('every provoke is refused by the native method, on an object the recorder never records or as an illegal invocation', async () => {
    const { g, calls, created } = fakeRealm();
    expect(await provoked(g)).toEqual([
      'threw NotSupportedError',
      'threw SyntaxError',
      'threw IndexSizeError',
      'threw TypeError',
      'rejected TypeError',
      'threw SyntaxError',
      'threw IndexSizeError',
      'threw NoModificationAllowedError',
      'threw NoModificationAllowedError',
      'threw TypeError',
      'threw TypeError',
      'threw TypeError',
      'threw TypeError',
      'threw TypeError',
      'threw TypeError',
      'threw TypeError',
    ]);
    expect(calls).toEqual([
      ['Element.attachShadow', 'input', [{ mode: 'open' }]], // a detached <input>: it cannot host a shadow root
      ['CSSStyleSheet.insertRule', 'constructed', ['}']], // an unadopted constructed sheet
      ['CSSStyleSheet.deleteRule', 'constructed', [0]],
      ['CSSStyleSheet.replaceSync', 'illegal', ['']], // called on a plain object
      ['CSSStyleSheet.replace', 'illegal', ['']],
      ['CSSStyleSheet.insertRule', 'constructed', ['@media all {}']], // building the grouping rule (accepted)
      ['CSSGroupingRule.insertRule', 'media', ['}']],
      ['CSSStyleSheet.insertRule', 'constructed', ['@media all {}']],
      ['CSSGroupingRule.deleteRule', 'media', [0]],
      ['CSSStyleDeclaration.setProperty', 'computed', ['color', 'red']], // a computed style: read-only
      ['CSSStyleDeclaration.removeProperty', 'computed', ['color']],
      ['HTMLInputElement.value', 'illegal', ['']],
      ['HTMLInputElement.checked', 'illegal', ['']],
      ['HTMLSelectElement.value', 'illegal', ['']],
      ['HTMLSelectElement.selectedIndex', 'illegal', ['']],
      ['HTMLTextAreaElement.value', 'illegal', ['']],
      ['HTMLOptionElement.selected', 'illegal', ['']],
      ['Document.adoptedStyleSheets', 'illegal', ['']], // the setter rrweb put on the document, on a plain object
    ]);
    // Nothing is put in any document (an inline <style> is a style-src violation under a strict CSP): only a detached <input>.
    expect(created).toEqual(['input']);
  });

  it('a document rrweb has not patched (no own adoptedStyleSheets setter yet), or an engine without a setter: that provoke does nothing', async () => {
    const { g, calls } = fakeRealm({ rrwebAdopted: false });
    delete (g as { HTMLOptionElement?: unknown }).HTMLOptionElement;
    const outcomes = await provoked(g);
    expect(outcomes.slice(-2)).toEqual(['returned', 'returned']);
    expect(calls.map(([name]) => name)).not.toContain('Document.adoptedStyleSheets');
  });

  // rrweb installs its patches in its own `load` listener. `record()` registers it before the probe registers this one, so it already
  // runs first; the task after `load` is DEFENSIVE (no measured path needs it: see the comment on `probeRecorderPatches`). Pinned here
  // so it is kept or removed deliberately, never by accident.
  it('while the document is still loading, the probe waits for `load` and then a task, and says when it ran', () => {
    const { g, calls, listeners, timers } = fakeRealm({ readyState: 'loading' });
    const mark = vi.fn();
    const done = vi.fn();
    probeRecorderPatches(g, mark, done);
    expect(mark).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(listeners.map(([type, , opts]) => [type, opts])).toEqual([['load', { once: true }]]);
    (listeners[0] as [string, () => void, unknown])[1](); // the window's load
    expect(mark).not.toHaveBeenCalled(); // rrweb's own `load` listener may not have run yet
    expect(timers.map(({ ms }) => ms)).toEqual([0]);
    expect(done).not.toHaveBeenCalled();
    timers[0]?.run();
    expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('runs once, however often `load` reaches it; a cancel once it ran removes nothing', () => {
    const { g, listeners, removed, timers } = fakeRealm({ readyState: 'loading' });
    const mark = vi.fn();
    const done = vi.fn();
    const cancel = probeRecorderPatches(g, mark, done);
    const listener = (listeners[0] as [string, () => void, unknown])[1];
    listener();
    listener();
    for (const timer of timers) timer.run();
    expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
    expect(done).toHaveBeenCalledTimes(1);
    cancel();
    expect(removed).toEqual([]);
    expect(timers.some(({ cleared }) => cleared)).toBe(false);
  });

  it('cancelled before `load` (the recording ended): the listener is removed, nothing is probed, `done` is never called', () => {
    const { g, listeners, removed, timers } = fakeRealm({ readyState: 'loading' });
    const mark = vi.fn();
    const done = vi.fn();
    const cancel = probeRecorderPatches(g, mark, done);
    cancel();
    const listener = (listeners[0] as [string, () => void, unknown])[1];
    expect(removed).toEqual([['load', listener]]);
    listener(); // a `load` already being dispatched still reaches it
    expect(timers).toEqual([]);
    expect(mark).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });

  it('cancelled after `load`, before the task: the task is cleared, nothing is probed', () => {
    const { g, listeners, timers } = fakeRealm({ readyState: 'loading' });
    const mark = vi.fn();
    const done = vi.fn();
    const cancel = probeRecorderPatches(g, mark, done);
    (listeners[0] as [string, () => void, unknown])[1]();
    cancel();
    expect(timers[0]?.cleared).toBe(true);
    timers[0]?.run(); // a task already queued still runs
    expect(mark).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    cancel(); // idempotent
  });

  it('a realm without timers probes in its `load` listener itself', () => {
    const { g, listeners } = fakeRealm({ readyState: 'loading' });
    delete (g as { setTimeout?: unknown }).setTimeout;
    const mark = vi.fn();
    const done = vi.fn();
    probeRecorderPatches(g, mark, done);
    (listeners[0] as [string, () => void, unknown])[1]();
    expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('probes at once (and says so) when the document is interactive or complete, has no addEventListener, or cannot be read', () => {
    for (const readyState of ['interactive', 'complete']) {
      const { g, listeners, timers } = fakeRealm({ readyState });
      const mark = vi.fn();
      const done = vi.fn();
      const cancel = probeRecorderPatches(g, mark, done);
      expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
      expect(done).toHaveBeenCalledTimes(1);
      expect(listeners).toEqual([]);
      expect(timers).toEqual([]);
      expect(() => cancel()).not.toThrow(); // nothing left to cancel
    }
    const { g } = fakeRealm({ readyState: 'loading' });
    delete (g as { addEventListener?: unknown }).addEventListener;
    const mark = vi.fn();
    probeRecorderPatches(g, mark);
    expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
    const hostile = {
      get document(): never {
        throw new Error('hostile');
      },
    } as unknown as PatchProbeGlobal;
    const markHostile = vi.fn();
    expect(() => probeRecorderPatches(hostile, markHostile)).not.toThrow();
    expect(markHostile).toHaveBeenCalledTimes(PATCH_PROVOKES.length);
  });

  it('a cancel that cannot remove the listener or clear the task never throws', () => {
    const { g, listeners } = fakeRealm({ readyState: 'loading' });
    const mark = vi.fn();
    (g as { removeEventListener?: unknown }).removeEventListener = () => {
      throw new Error('remove');
    };
    (g as { clearTimeout?: unknown }).clearTimeout = () => {
      throw new Error('clear');
    };
    const cancel = probeRecorderPatches(g, mark);
    (listeners[0] as [string, () => void, unknown])[1]();
    expect(() => cancel()).not.toThrow();
    expect(mark).not.toHaveBeenCalled();
  });

  it('a `done` that throws is contained', () => {
    const { g } = fakeRealm({ readyState: 'complete' });
    expect(() =>
      probeRecorderPatches(g, vi.fn(), () => {
        throw new Error('done');
      }),
    ).not.toThrow();
  });

  it('never throws: a realm without the methods, or a marker that throws', () => {
    expect(() => probeRecorderPatches({})).not.toThrow();
    const mark = vi.fn(() => {
      throw new Error('marker');
    });
    expect(() => probeRecorderPatches(fakeRealm().g, mark)).not.toThrow();
    expect(mark).toHaveBeenCalledTimes(PATCH_PROVOKES.length); // one failing marker does not stop the rest
  });

  it("with core's markSdkPatch: a patch like rrweb's is no longer the first user frame of the application's refused call", () => {
    const { g } = fakeRealm();
    // rrweb's stylesheet observer: a Proxy over the native insertRule whose apply trap calls it from one place.
    const proto = (g.CSSStyleSheet as unknown as { prototype: { insertRule: unknown } }).prototype;
    const native = proto.insertRule as (this: unknown, ...args: unknown[]) => unknown;
    proto.insertRule = new Proxy(native, {
      apply: (target, receiver, args) => target.apply(receiver, args),
    });
    try {
      const sheet = new (g.CSSStyleSheet as { new (): CSSStyleSheet })();
      let caught: unknown;
      function appInsertsABadRule(): void {
        try {
          sheet.insertRule('}');
        } catch (error) {
          caught = error;
        }
      }
      const firstUser = () =>
        (buildCrashJson(caught, { parseStack: parseV8Stack }) as CrashJson).exception.frames.find(
          (f) => f.user,
        )?.data?.member;
      appInsertsABadRule();
      expect(firstUser()).not.toBe('appInsertsABadRule'); // the patch (or the native stand-in) is
      probeRecorderPatches(g);
      appInsertsABadRule();
      expect(firstUser()).toBe('appInsertsABadRule');
    } finally {
      proto.insertRule = native;
    }
  });
});

import type { BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createUiStateProvider, createUiStateSource, uiStateSourceFor } from './ui-state-source';

function fakeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const opts = new Map<string, unknown>();
  return {
    isExtended: undefined as unknown,
    addEventListener(type: string, l: (event: Event) => void, o?: unknown) {
      const set = listeners.get(type) ?? new Set();
      set.add(l);
      listeners.set(type, set);
      opts.set(type, o);
    },
    removeEventListener(type: string, l: (event: Event) => void, o?: unknown) {
      // a capture listener is only removed by a capture removal (as in a real browser)
      if (opts.get(type) === true && o !== true) return;
      listeners.get(type)?.delete(l);
    },
    emit(type: string, event: unknown = {}) {
      for (const l of [...(listeners.get(type) ?? [])]) l(event as Event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
    opt: (type: string) => opts.get(type),
  };
}

const video = (over: Record<string, unknown> = {}) => ({
  tagName: 'VIDEO',
  id: 'player',
  getAttribute: (n: string) => (n === 'class' ? 'hero' : null),
  closest: () => null,
  ...over,
});

function setup(screenExtended?: unknown) {
  const win = fakeTarget();
  const doc = fakeTarget();
  const screen = fakeTarget();
  screen.isExtended = screenExtended;
  const source = createUiStateSource({ window: win, document: doc, screen });
  const seen: BreadcrumbInput[] = [];
  const off = source.on('breadcrumb', (c) => seen.push(c));
  return { win, doc, screen, source, seen, off };
}

describe('ui state source', () => {
  it('records print phases', () => {
    const { win, seen } = setup();
    win.emit('beforeprint');
    win.emit('afterprint');
    expect(seen.every((c) => c.type === 'user' && c.level === 'info')).toBe(true);
    expect(seen.map((c) => [c.category, c.data, c.message])).toEqual([
      ['ui.print', { phase: 'before' }, 'Print dialog opened'],
      ['ui.print', { phase: 'after' }, 'Print dialog closed'],
    ]);
  });

  it('records picture-in-picture with a described target, in the capture phase', () => {
    const { doc, seen } = setup();
    expect(doc.opt('enterpictureinpicture')).toBe(true);
    expect(doc.opt('leavepictureinpicture')).toBe(true);
    doc.emit('enterpictureinpicture', { target: video() });
    doc.emit('leavepictureinpicture', { target: video() });
    expect(seen.map((c) => c.message)).toEqual([
      'Entered picture-in-picture',
      'Left picture-in-picture',
    ]);
    expect(seen[0]).toMatchObject({
      type: 'user',
      level: 'info',
      category: 'ui.pip',
      data: { state: 'enter', 'view.id': 'player', 'view.class': 'hero', 'view.tag': 'video' },
    });
    expect(seen[1]?.data).toMatchObject({ state: 'leave' });
  });

  it('records fullscreen enter/exit with the element, from the document state', () => {
    const { doc, seen } = setup();
    const d = doc as unknown as { fullscreenElement: unknown };
    const el = video();
    d.fullscreenElement = el;
    doc.emit('fullscreenchange', { target: el });
    d.fullscreenElement = null;
    doc.emit('fullscreenchange', { target: el });
    d.fullscreenElement = undefined; // an engine without the property reads as undefined
    doc.emit('fullscreenchange', { target: el });
    expect(doc.opt('fullscreenchange')).toBe(true);
    expect(seen.map((c) => [c.category, c.message, (c.data as { state: string }).state])).toEqual([
      ['ui.fullscreen', 'Entered fullscreen', 'enter'],
      ['ui.fullscreen', 'Left fullscreen', 'exit'],
      ['ui.fullscreen', 'Left fullscreen', 'exit'],
    ]);
    expect(seen[0]?.data).toMatchObject({ 'view.id': 'player', 'view.tag': 'video' });
  });

  it('treats an event with no target on a document with no fullscreen element as an exit', () => {
    const { doc, seen } = setup();
    doc.emit('fullscreenchange', {});
    expect(seen[0]?.data).toMatchObject({ state: 'exit' });
  });

  it('records leaving a NESTED fullscreen element as an exit, not an enter', () => {
    const { doc, seen } = setup();
    const outer = video({ id: 'shell' });
    const inner = video({ id: 'inner' });
    (doc as unknown as { fullscreenElement: unknown }).fullscreenElement = outer; // inner left; outer remains
    doc.emit('fullscreenchange', { target: inner });
    expect(seen[0]?.data).toMatchObject({ state: 'exit', 'view.id': 'inner' });
  });

  it('drops a masked fullscreen element', () => {
    const { doc, seen } = setup();
    doc.emit('fullscreenchange', { target: video({ closest: () => ({}) }) });
    expect(seen).toEqual([]);
  });

  it('drops a masked picture-in-picture target entirely', () => {
    const { doc, seen } = setup();
    doc.emit('enterpictureinpicture', { target: video({ closest: () => ({}) }) });
    expect(seen).toEqual([]);
  });

  it('omits descriptor keys the target does not carry', () => {
    const { doc, seen } = setup();
    doc.emit('enterpictureinpicture', { target: null });
    expect(seen[0]?.data).toStrictEqual({ state: 'enter' });
  });

  it('ignores untrusted (script-dispatched) events', () => {
    const { win, doc, seen } = setup(false);
    win.emit('beforeprint', { isTrusted: false });
    doc.emit('enterpictureinpicture', { isTrusted: false, target: video() });
    expect(seen).toEqual([]);
  });

  it('reports only a CHANGE of screen.isExtended; the baseline is silent', () => {
    const { screen, seen } = setup(false);
    screen.emit('change');
    expect(seen).toEqual([]);
    screen.isExtended = true;
    screen.emit('change');
    screen.emit('change'); // same value again
    screen.isExtended = false;
    screen.emit('change');
    expect(seen.every((c) => c.type === 'system' && c.level === 'info')).toBe(true);
    expect(seen.map((c) => [c.category, c.data, c.message])).toEqual([
      ['display.extended', { isExtended: true }, 'Multiple displays in use'],
      ['display.extended', { isExtended: false }, 'Single display in use'],
    ]);
  });

  it('does not listen to screen where isExtended is unsupported or unreadable', () => {
    expect(setup(undefined).screen.count('change')).toBe(0);
    const win = fakeTarget();
    const screen = fakeTarget();
    Object.defineProperty(screen, 'isExtended', {
      get() {
        throw new Error('hostile');
      },
    });
    createUiStateSource({ window: win, screen }).on('breadcrumb', () => {});
    expect(screen.count('change')).toBe(0);
  });

  it('ignores a screen change whose value became unreadable', () => {
    const { screen, seen } = setup(false);
    screen.isExtended = 'nope';
    screen.emit('change');
    expect(seen).toEqual([]);
  });

  it('never throws into the dispatch, even for a hostile target', () => {
    const { doc, win, seen } = setup();
    const hostile = {
      get tagName(): string {
        throw new Error('boom');
      },
    };
    expect(() => doc.emit('enterpictureinpicture', { target: hostile })).not.toThrow();
    expect(() =>
      win.emit('beforeprint', {
        get isTrusted() {
          throw new Error('x');
        },
      }),
    ).not.toThrow();
    expect(seen).toEqual([]);
  });

  it('detaches every listener when the last subscriber leaves', () => {
    const { win, doc, screen, off } = setup(false);
    expect(win.count('beforeprint') + win.count('afterprint')).toBe(2);
    expect(
      doc.count('enterpictureinpicture') +
        doc.count('leavepictureinpicture') +
        doc.count('fullscreenchange'),
    ).toBe(3);
    expect(screen.count('change')).toBe(1);
    off();
    expect(win.count('beforeprint') + win.count('afterprint')).toBe(0);
    expect(
      doc.count('enterpictureinpicture') +
        doc.count('leavepictureinpicture') +
        doc.count('fullscreenchange'),
    ).toBe(0);
    expect(screen.count('change')).toBe(0);
  });

  it('tolerates absent surfaces and the default env', () => {
    const source = createUiStateSource();
    const off = source.on('breadcrumb', () => {});
    off();
  });

  it('masks by the [data-bugsee-hidden] selector by default', () => {
    const { doc, seen } = setup();
    const closest = vi.fn(() => null);
    doc.emit('enterpictureinpicture', { target: video({ closest }) });
    expect(closest).toHaveBeenCalledWith('[data-bugsee-hidden]');
    expect(seen).toHaveLength(1);
  });

  it('honours the app mask selector', () => {
    const win = fakeTarget();
    const doc = fakeTarget();
    const source = createUiStateSource({ window: win, document: doc, maskSelector: '.secret' });
    const seen: BreadcrumbInput[] = [];
    source.on('breadcrumb', (c) => seen.push(c));
    const closest = vi.fn((sel: string) => (sel === '.secret' ? {} : null));
    doc.emit('enterpictureinpicture', { target: video({ closest }) });
    expect(closest).toHaveBeenCalledWith('.secret');
    expect(seen).toEqual([]);
  });
});

describe('uiStateSourceFor', () => {
  it('self-skips when the window offers nothing to listen to', () => {
    expect(uiStateSourceFor(undefined, undefined)).toBeUndefined();
    expect(uiStateSourceFor({}, {})).toBeUndefined();
    const onError = vi.fn();
    expect(uiStateSourceFor(null as never, null as never, {}, onError)).toBeUndefined();
    expect(onError).not.toHaveBeenCalled(); // null is "absent", not a hostile window
    // an object that can add but not remove listeners cannot be detached cleanly: not listened to
    expect(uiStateSourceFor({ addEventListener() {} }, undefined)).toBeUndefined();
  });

  it('builds from a window with a screen and shares via the carrier', () => {
    const screen = Object.assign(fakeTarget(), { isExtended: false });
    const win = Object.assign(fakeTarget(), { screen });
    const carrier = {};
    const a = uiStateSourceFor(win, undefined, carrier);
    expect(a).toBeDefined();
    a?.on('breadcrumb', () => {});
    expect(screen.count('change')).toBe(1);
    expect(uiStateSourceFor(win, undefined, carrier)).toBe(a);
  });

  it('does not listen to a screen that cannot take listeners', () => {
    const win = fakeTarget();
    const source = uiStateSourceFor(
      Object.assign(win, { screen: { isExtended: true } }),
      undefined,
      {},
    );
    expect(source).toBeDefined();
    expect(() => source?.on('breadcrumb', () => {})).not.toThrow();
    expect(win.count('beforeprint')).toBe(1);
  });

  it('builds from a window that offers only a listenable screen', () => {
    const screen = Object.assign(fakeTarget(), { isExtended: true });
    const source = uiStateSourceFor({ screen }, undefined, {});
    const seen: BreadcrumbInput[] = [];
    source?.on('breadcrumb', (c) => seen.push(c));
    screen.isExtended = false;
    screen.emit('change');
    expect(seen.map((c) => c.data)).toEqual([{ isExtended: false }]);
  });

  it('reports a hostile window and self-skips instead of throwing', () => {
    const win = {
      get addEventListener(): never {
        throw new Error('hostile');
      },
    };
    const onError = vi.fn();
    expect(uiStateSourceFor(win, undefined, {}, onError)).toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('reports a throwing screen read and still builds from the other surfaces', () => {
    const win = fakeTarget();
    Object.defineProperty(win, 'screen', {
      get() {
        throw new Error('blocked');
      },
    });
    const onError = vi.fn();
    const source = uiStateSourceFor(win, undefined, {}, onError);
    expect(source).toBeDefined();
    expect(onError).toHaveBeenCalledOnce();
    source?.on('breadcrumb', () => {});
    expect(win.count('beforeprint')).toBe(1);
  });
});

describe('createUiStateProvider', () => {
  const emitAll = (h: ReturnType<typeof setup>) => {
    h.win.emit('beforeprint');
    h.doc.emit('enterpictureinpicture', { target: video() });
    h.doc.emit('fullscreenchange', { target: video() });
    h.screen.isExtended = true;
    h.screen.emit('change');
  };

  it('the state provider forwards only print and display.extended, gated by captureBreadcrumbs', () => {
    const h = setup(false);
    const sink = vi.fn();
    const provider = createUiStateProvider(h.source, sink, undefined, 'state');
    expect(provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
    expect(provider.name).toBe('ui-state');
    provider.start({} as OptionsContainer);
    emitAll(h);
    expect(sink.mock.calls.map((c) => c[0].category)).toEqual(['ui.print', 'display.extended']);
    provider.stop();
    h.win.emit('afterprint');
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('the interaction provider forwards only pip and fullscreen, gated by captureInteractions', () => {
    const h = setup(false);
    const sink = vi.fn();
    const provider = createUiStateProvider(h.source, sink, undefined, 'interaction');
    expect(provider.controllingOption).toBe(BugseeOption.CaptureInteractions);
    expect(provider.name).toBe('ui-state-interactions');
    provider.start({} as OptionsContainer);
    emitAll(h);
    expect(sink.mock.calls.map((c) => c[0].category)).toEqual(['ui.pip', 'ui.fullscreen']);
    provider.stop();
    h.doc.emit('leavepictureinpicture', { target: video() });
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('drops crumbs during a blackout (both kinds)', () => {
    for (const kind of ['state', 'interaction'] as const) {
      const h = setup(false);
      const sink = vi.fn();
      let active = true;
      const provider = createUiStateProvider(
        h.source,
        sink,
        { isActive: () => active } as never,
        kind,
      );
      provider.start({} as OptionsContainer);
      emitAll(h);
      expect(sink).not.toHaveBeenCalled();
      active = false;
      h.win.emit('afterprint');
      h.doc.emit('leavepictureinpicture', { target: video() });
      expect(sink).toHaveBeenCalledTimes(1);
    }
  });
});

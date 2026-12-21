import {
  createSystemEventsProvider,
  type SystemEvent,
  type SystemEventSource,
} from '@bugsee/capture';
import { EventName, eventParamProblems } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createGraphicsContextSource,
  GRAPHICS_EVENT_CAP,
  type GraphicsEventTarget,
  mergeSystemEventSources,
} from './graphics-context-source';

type Listener = (event: Event) => void;

function fakeWindow() {
  const listeners = new Map<string, { fn: Listener; capture: unknown }[]>();
  const win: GraphicsEventTarget = {
    addEventListener(type, fn, capture) {
      listeners.set(type, [...(listeners.get(type) ?? []), { fn, capture }]);
    },
    removeEventListener(type, fn, capture) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l.fn !== fn || l.capture !== capture),
      );
    },
  };
  const fire = (type: string, event: object) => {
    const e = Object.create(null, Object.getOwnPropertyDescriptors({ type, ...{} }));
    for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(event)))
      Object.defineProperty(e, k, d);
    for (const l of listeners.get(type) ?? []) l.fn(e as Event);
  };
  const count = (type: string) => (listeners.get(type) ?? []).length;
  return { win, fire, count, listeners };
}

function canvas(over: Record<string, unknown> = {}) {
  return {
    tagName: 'CANVAS',
    id: 'game',
    getAttribute: (n: string) => (n === 'class' ? 'hero' : null),
    closest: () => null,
    ...over,
  };
}

function setup(onError?: (e: unknown) => void) {
  const w = fakeWindow();
  const src = createGraphicsContextSource({ window: w.win, ...(onError ? { onError } : {}) });
  const events: SystemEvent[] = [];
  const off = src.on('event', (e) => events.push(e));
  return { ...w, src, events, off };
}

describe('graphics context source', () => {
  it('caps at the 50 events the spec states', () => {
    expect(GRAPHICS_EVENT_CAP).toBe(50);
  });

  it('listens in the CAPTURE phase for all four events, and only while subscribed', () => {
    const { count, listeners, off } = setup();
    for (const t of [
      'webglcontextlost',
      'webglcontextrestored',
      'contextlost',
      'contextrestored',
    ]) {
      expect(count(t)).toBe(1);
      expect(listeners.get(t)?.[0]?.capture).toBe(true);
    }
    off();
    for (const t of [
      'webglcontextlost',
      'webglcontextrestored',
      'contextlost',
      'contextrestored',
    ]) {
      expect(count(t)).toBe(0);
    }
  });

  it('maps WebGL loss and restore, with a PII-safe target and the status message', () => {
    const { fire, events } = setup();
    fire('webglcontextlost', { target: canvas(), statusMessage: 'GPU reset' });
    fire('webglcontextrestored', { target: canvas(), statusMessage: '' });
    expect(events).toEqual([
      {
        name: EventName.GRAPHICS_CONTEXT_LOST,
        params: { api: 'webgl', target: 'canvas#game.hero', statusMessage: 'GPU reset' },
      },
      {
        name: EventName.GRAPHICS_CONTEXT_RESTORED,
        params: { api: 'webgl', target: 'canvas#game.hero' },
      },
    ]);
    for (const e of events) expect(eventParamProblems(e.name, e.params ?? {})).toEqual([]);
  });

  it('maps 2D canvas loss and restore', () => {
    const { fire, events } = setup();
    fire('contextlost', { target: canvas() });
    fire('contextrestored', { target: canvas() });
    expect(events.map((e) => [e.name, e.params?.api])).toEqual([
      [EventName.GRAPHICS_CONTEXT_LOST, '2d'],
      [EventName.GRAPHICS_CONTEXT_RESTORED, '2d'],
    ]);
  });

  it('truncates a long canvas label to 128 characters', () => {
    const { fire, events } = setup();
    fire('contextlost', {
      target: canvas({ id: 'a'.repeat(300), getAttribute: () => null }),
    });
    expect(events[0]?.params?.target).toBe(`canvas#${'a'.repeat(121)}`);
    expect((events[0]?.params?.target as string).length).toBe(128);
  });

  it('truncates a long status message and drops a non-string one', () => {
    const { fire, events } = setup();
    fire('webglcontextlost', { target: canvas(), statusMessage: 'x'.repeat(500) });
    fire('webglcontextlost', { target: canvas(), statusMessage: 42 });
    expect((events[0]?.params?.statusMessage as string).length).toBe(128);
    expect(events[1]?.params).not.toHaveProperty('statusMessage');
  });

  it.each([
    [
      'a masked subtree',
      { closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null) },
    ],
    ['a replay block marker', { closest: (s: string) => (s.includes('bugsee-block') ? {} : null) }],
  ])('omits the target under %s', (_n, over) => {
    const { fire, events } = setup();
    fire('webglcontextlost', { target: canvas(over) });
    expect(events).toEqual([{ name: EventName.GRAPHICS_CONTEXT_LOST, params: { api: 'webgl' } }]);
  });

  it('omits the target when it is not an element, and still reports the loss', () => {
    const { fire, events } = setup();
    fire('contextlost', { target: null });
    expect(events).toEqual([{ name: EventName.GRAPHICS_CONTEXT_LOST, params: { api: '2d' } }]);
  });

  it('never reads canvas content', () => {
    const { fire } = setup();
    const toDataURL = vi.fn();
    const getContext = vi.fn();
    fire('webglcontextlost', {
      target: canvas({ toDataURL, getContext, getImageData: toDataURL }),
    });
    expect(toDataURL).not.toHaveBeenCalled();
    expect(getContext).not.toHaveBeenCalled();
  });

  it('caps the events per activation, and re-arms on a new activation', () => {
    const { fire, events, off, src, count, win } = setup();
    for (let i = 0; i < GRAPHICS_EVENT_CAP + 10; i++) fire('contextlost', { target: canvas() });
    expect(events).toHaveLength(GRAPHICS_EVENT_CAP);
    // `restored` has its own budget: a flapping GPU that exhausted the losses must still report that it recovered
    fire('contextrestored', { target: canvas() });
    expect(events).toHaveLength(GRAPHICS_EVENT_CAP + 1);
    expect(events.at(-1)?.name).toBe(EventName.GRAPHICS_CONTEXT_RESTORED);
    for (let i = 0; i < GRAPHICS_EVENT_CAP + 10; i++) fire('contextrestored', { target: canvas() });
    expect(events.filter((e) => e.name === EventName.GRAPHICS_CONTEXT_RESTORED)).toHaveLength(
      GRAPHICS_EVENT_CAP,
    );
    off();
    const again: SystemEvent[] = [];
    const offAgain = src.on('event', (e) => again.push(e));
    fire('contextlost', { target: canvas() });
    fire('contextrestored', { target: canvas() });
    expect(again.map((e) => e.name)).toEqual([
      EventName.GRAPHICS_CONTEXT_LOST,
      EventName.GRAPHICS_CONTEXT_RESTORED,
    ]);
    // each cycle's teardown removes exactly the four listeners it added (no stale remove-callbacks carried over)
    const removed = vi.spyOn(win, 'removeEventListener');
    offAgain();
    expect(removed).toHaveBeenCalledTimes(4);
    expect(count('contextlost')).toBe(0);
  });

  it('a flapping WebGL + 2D GPU is capped at 50 lost and 50 restored in total, across both APIs', () => {
    const { fire, events } = setup();
    for (let i = 0; i < GRAPHICS_EVENT_CAP + 10; i++) {
      fire(i % 2 === 0 ? 'webglcontextlost' : 'contextlost', { target: canvas() });
      fire(i % 2 === 0 ? 'webglcontextrestored' : 'contextrestored', { target: canvas() });
    }
    const lost = events.filter((e) => e.name === EventName.GRAPHICS_CONTEXT_LOST);
    const restored = events.filter((e) => e.name === EventName.GRAPHICS_CONTEXT_RESTORED);
    expect(lost).toHaveLength(GRAPHICS_EVENT_CAP);
    expect(restored).toHaveLength(GRAPHICS_EVENT_CAP);
    expect(new Set(lost.map((e) => e.params?.api))).toEqual(new Set(['webgl', '2d']));
  });

  it('a throwing target description fails closed: the event is still emitted without a target', () => {
    const { fire, events } = setup();
    const hostile = {
      get tagName(): string {
        throw new Error('boom');
      },
    };
    fire('contextlost', { target: hostile });
    expect(events).toEqual([{ name: EventName.GRAPHICS_CONTEXT_LOST, params: { api: '2d' } }]);
  });

  it('a throwing event-target read never throws into the dispatch, and is reported', () => {
    const onError = vi.fn();
    const { fire, events } = setup(onError);
    const hostile = {
      get target(): never {
        throw new Error('boom');
      },
    };
    expect(() => fire('contextlost', hostile)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ name: EventName.GRAPHICS_CONTEXT_LOST, params: { api: '2d' } }]);
  });

  it('is inert without a window', () => {
    const src = createGraphicsContextSource({});
    const events: SystemEvent[] = [];
    const off = src.on('event', (e) => events.push(e));
    off();
    expect(events).toEqual([]);
  });

  it('merges two sources into one that delivers from both and unsubscribes both', () => {
    const a = fakeWindow();
    const b = fakeWindow();
    const merged = mergeSystemEventSources(
      createGraphicsContextSource({ window: a.win }),
      createGraphicsContextSource({ window: b.win }),
    );
    const events: SystemEvent[] = [];
    const off = merged.on('event', (e) => events.push(e));
    a.fire('contextlost', { target: canvas() });
    b.fire('webglcontextrestored', { target: canvas() });
    expect(events.map((e) => e.name)).toEqual([
      EventName.GRAPHICS_CONTEXT_LOST,
      EventName.GRAPHICS_CONTEXT_RESTORED,
    ]);
    off();
    expect(a.count('contextlost')).toBe(0);
    expect(b.count('contextlost')).toBe(0);
  });

  it('a hostile statusMessage getter is reported and the event is still emitted without it', () => {
    const onError = vi.fn();
    const { fire, events } = setup(onError);
    const e = {
      target: canvas(),
      get statusMessage(): never {
        throw new Error('boom');
      },
    };
    expect(() => fire('webglcontextlost', e)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      {
        name: EventName.GRAPHICS_CONTEXT_LOST,
        params: { api: 'webgl', target: 'canvas#game.hero' },
      },
    ]);
  });

  it('the merged source reports a throwing downstream listener through onError', () => {
    const onError = vi.fn();
    const a = fakeWindow();
    const merged = mergeSystemEventSources(
      createGraphicsContextSource({ window: a.win }),
      createGraphicsContextSource({ window: fakeWindow().win }),
      onError,
    );
    const off = merged.on('event', () => {
      throw new Error('downstream');
    });
    a.fire('contextlost', { target: canvas() });
    off();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('downstream');
  });

  it('the merged source with a throwing reporter and a throwing listener never throws into the dispatch', () => {
    const a = fakeWindow();
    const merged = mergeSystemEventSources(
      createGraphicsContextSource({ window: a.win }),
      createGraphicsContextSource({ window: fakeWindow().win }),
      () => {
        throw new Error('reporter down');
      },
    );
    const off = merged.on('event', () => {
      throw new Error('downstream');
    });
    expect(() => a.fire('contextlost', { target: canvas() })).not.toThrow();
    off();
  });

  it('a throwing listener on the source is reported through onError', () => {
    const onError = vi.fn();
    const { fire, src } = setup(onError);
    src.on('event', () => {
      throw new Error('downstream');
    });
    fire('contextlost', { target: canvas() });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('downstream');
  });

  it('a reporter that itself throws never escapes into the event dispatch', () => {
    const { fire, src } = setup(() => {
      throw new Error('reporter down');
    });
    src.on('event', () => {
      throw new Error('downstream');
    });
    expect(() => fire('contextlost', { target: canvas() })).not.toThrow();
  });

  it('only reads statusMessage for WebGL events (a 2D event has none)', () => {
    const { fire, events } = setup();
    fire('contextlost', { target: canvas(), statusMessage: 'synthetic' });
    expect(events[0]?.params).toEqual({ api: '2d', target: 'canvas#game.hero' });
  });

  it('an injected window wins over the host window', () => {
    const host = fakeWindow();
    const injected = fakeWindow();
    vi.stubGlobal('window', host.win);
    try {
      const off = createGraphicsContextSource({ window: injected.win }).on('event', () => {});
      expect(injected.count('contextlost')).toBe(1);
      expect(host.count('contextlost')).toBe(0);
      off();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a source that throws on subscribe releases the earlier subscription itself', () => {
    const a = fakeWindow();
    const primary = createGraphicsContextSource({ window: a.win });
    const failing = {
      on: () => {
        throw new Error('subscribe failed');
      },
    } as unknown as SystemEventSource;
    const merged = mergeSystemEventSources(primary, failing);
    const listener = () => {};
    expect(() => merged.on('event', listener)).toThrow('subscribe failed');
    // released by the failed activation itself: the caller got no unsubscribe handle to do it
    expect(a.count('contextlost')).toBe(0);
  });

  it('a window that throws on a later registration releases the earlier listeners itself', () => {
    const w = fakeWindow();
    let calls = 0;
    const win: GraphicsEventTarget = {
      addEventListener(type, fn, capture) {
        if (++calls === 3) throw new Error('rejected');
        w.win.addEventListener(type, fn, capture);
      },
      removeEventListener: (type, fn, capture) => w.win.removeEventListener(type, fn, capture),
    };
    const src = createGraphicsContextSource({ window: win });
    const listener = () => {};
    expect(() => src.on('event', listener)).toThrow('rejected');
    expect(w.count('webglcontextlost') + w.count('webglcontextrestored')).toBe(0);
  });

  it('the merged source guards its reporter against a throwing reporter, even over a plain primary source', () => {
    let deliver: ((e: SystemEvent) => void) | undefined;
    const plain = {
      on: (_stage: string, fn: (e: SystemEvent) => void) => {
        deliver = fn;
        return () => {};
      },
    } as unknown as SystemEventSource;
    const merged = mergeSystemEventSources(
      plain,
      createGraphicsContextSource({ window: fakeWindow().win }),
      () => {
        throw new Error('reporter down');
      },
    );
    merged.on('event', () => {
      throw new Error('downstream');
    });
    expect(() => deliver?.({ name: EventName.GRAPHICS_CONTEXT_LOST })).not.toThrow();
  });

  it('the merged source re-subscribes cleanly on a second activation, releasing each cycle once', () => {
    const w = fakeWindow();
    const inner = createGraphicsContextSource({ window: w.win });
    const onSpy = vi.spyOn(inner, 'on');
    const merged = mergeSystemEventSources(
      inner,
      createGraphicsContextSource({ window: fakeWindow().win }),
    );
    const first = merged.on('event', () => {});
    first();
    const second = merged.on('event', () => {});
    expect(w.count('contextlost')).toBe(1);
    second();
    expect(w.count('contextlost')).toBe(0);
    expect(onSpy).toHaveBeenCalledTimes(2);
  });

  it('a failed start through the real events provider leaves nothing attached after stop()', () => {
    const a = fakeWindow();
    const failing = {
      on: () => {
        throw new Error('subscribe failed');
      },
    } as unknown as SystemEventSource;
    const provider = createSystemEventsProvider(
      mergeSystemEventSources(createGraphicsContextSource({ window: a.win }), failing),
    );
    expect(() => provider.start(undefined as never)).toThrow('subscribe failed');
    provider.stop();
    expect(a.count('contextlost')).toBe(0);
  });

  it('falls back to the host window when none is injected', () => {
    const w = fakeWindow();
    vi.stubGlobal('window', w.win);
    try {
      const src = createGraphicsContextSource();
      const events: SystemEvent[] = [];
      const off = src.on('event', (e) => events.push(e));
      w.fire('contextlost', { target: canvas() });
      off();
      expect(events).toHaveLength(1);
      expect(w.count('contextlost')).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

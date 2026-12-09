import type { Bugsee } from '@bugsee/web-adapter';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { BugseeProfiler, recordReactRenderSpan, withBugseeProfiler } from './profiler';

// A fake client whose ext('performance').getActiveSpan() returns a span recording child spans.
function fakeActive() {
  const recordChildSpan = vi.fn();
  const span = { recordChildSpan };
  const client = {
    ext: (name: string) => (name === 'performance' ? { getActiveSpan: () => span } : undefined),
  } as unknown as Bugsee;
  return { client, recordChildSpan };
}

const profile = {
  id: 'Dashboard',
  phase: 'update',
  actualDuration: 12.5,
  baseDuration: 30,
  startTime: 100,
  commitTime: 118,
};

describe('recordReactRenderSpan', () => {
  it('records a `ui.render` child span on the active transaction (epoch-shifted by timeOrigin)', () => {
    const { client, recordChildSpan } = fakeActive();
    recordReactRenderSpan(profile, { getClient: () => client, timeOrigin: 1000 });
    expect(recordChildSpan).toHaveBeenCalledTimes(1);
    const [op, opts] = recordChildSpan.mock.calls[0] as [string, Record<string, unknown>];
    expect(op).toBe('ui.render');
    expect(opts.startTimestampMs).toBe(1100); // timeOrigin + startTime
    expect(opts.endTimestampMs).toBe(1118); // timeOrigin + commitTime
    expect(opts.description).toBe('Dashboard');
    expect(opts.attributes).toMatchObject({
      'ui.render_phase': 'update',
      'ui.render_duration_ms': 12.5, // React's actualDuration (the explicit durationMs)
      'ui.render_base_duration_ms': 30, // the React-specific extra routed through the shared recorder
    });
  });

  it('is a no-op when there is no active transaction', () => {
    const client = {
      ext: () => ({ getActiveSpan: () => undefined }),
    } as unknown as Bugsee;
    const recordChildSpan = vi.fn();
    expect(() => recordReactRenderSpan(profile, { getClient: () => client })).not.toThrow();
    expect(recordChildSpan).not.toHaveBeenCalled();
  });

  it('is a no-op when no SDK / performance ext is available', () => {
    expect(() => recordReactRenderSpan(profile, { getClient: () => undefined })).not.toThrow();
  });

  it('defaults timeOrigin to the global performance.timeOrigin', () => {
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', { timeOrigin: 500 });
    try {
      recordReactRenderSpan(profile, { getClient: () => client });
      expect(
        (recordChildSpan.mock.calls[0]?.[1] as { startTimestampMs: number }).startTimestampMs,
      ).toBe(600); // 500 + 100
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to a live Date.now()-reconstructed origin when performance.timeOrigin is unavailable', () => {
    // The host has a `performance` global but no `timeOrigin` field on it (no `now` either, here) — the old
    // `?? 0` fallback stamped every span at ~1970; the fix reconstructs a real (if less precise) epoch
    // anchor from Date.now() instead.
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', {});
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    try {
      recordReactRenderSpan(profile, { getClient: () => client });
      const opts = recordChildSpan.mock.calls[0]?.[1] as {
        startTimestampMs: number;
        endTimestampMs: number;
      };
      expect(opts.startTimestampMs).toBe(2_000_100); // 2_000_000 + startTime(100)
      expect(opts.endTimestampMs).toBe(2_000_118); // 2_000_000 + commitTime(118)
      expect(dateNowSpy).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to a Date.now()-reconstructed origin when there is no `performance` global AT ALL', () => {
    // Distinct from the case above: there the global exists and lacks the field; here the whole object is
    // missing, which is the non-browser host this React-free escape hatch is meant to be callable from.
    // Must not throw OUTSIDE `recordRenderSpan`'s own guard — that would escape into React's commit phase.
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', undefined);
    vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
    try {
      expect(() => recordReactRenderSpan(profile, { getClient: () => client })).not.toThrow();
      expect(
        (recordChildSpan.mock.calls[0]?.[1] as { startTimestampMs: number }).startTimestampMs,
      ).toBe(3_000_100); // 3_000_000 + startTime
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back to a reconstructed origin when performance.timeOrigin is NaN (typeof NaN === "number")', () => {
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', { timeOrigin: NaN, now: () => 40 });
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    try {
      recordReactRenderSpan(profile, { getClient: () => client });
      const opts = recordChildSpan.mock.calls[0]?.[1] as { startTimestampMs: number };
      // origin = Date.now() - now() = 5_000_000 - 40 = 4_999_960; + startTime(100) = 5_000_060
      expect(opts.startTimestampMs).toBe(5_000_060);
      expect(Number.isNaN(opts.startTimestampMs)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back when performance.timeOrigin is a non-number arriving through an unchecked cast', () => {
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', { timeOrigin: 'nope' as unknown as number, now: () => 40 });
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    try {
      recordReactRenderSpan(profile, { getClient: () => client });
      const opts = recordChildSpan.mock.calls[0]?.[1] as { startTimestampMs: number };
      expect(opts.startTimestampMs).toBe(5_000_060);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('falls back when the global performance.timeOrigin is a literal 0 (not a real epoch anchor)', () => {
    const { client, recordChildSpan } = fakeActive();
    vi.stubGlobal('performance', { timeOrigin: 0, now: () => 40 });
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    try {
      recordReactRenderSpan(profile, { getClient: () => client });
      const opts = recordChildSpan.mock.calls[0]?.[1] as { startTimestampMs: number };
      expect(opts.startTimestampMs).toBe(5_000_060); // NOT 0 + 100
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('BugseeProfiler', () => {
  // The direct-call test that lived here — `BugseeProfiler({...})` invoked as a plain function, asserting
  // `element.type === Profiler` and driving `props.onRender` by hand — became invalid when the component
  // gained hooks for the production fallback: calling a hook component outside a renderer
  // throws "Invalid hook call".
  //
  // Its three assertions are all covered by `profiler.render.test.ts`, which renders through real react-dom
  // and asserts the absence of `ui.render_source` — i.e. that the span came from React's own Profiler and
  // not from the post-commit fallback, which records an indistinguishable `ui.render` span otherwise. (That
  // assertion was named in this comment before it existed; it does now.) What stays here is the recording
  // core's half of the same contract: fed React's numbers and no `source`, it must not invent one.
  it('uses React’s own timings in development, not the fallback measurement', () => {
    const { client, recordChildSpan } = fakeActive();
    // Drive the recording core exactly as the live-Profiler path does: no `source`, React's numbers.
    recordReactRenderSpan(
      {
        id: 'Page',
        phase: 'mount',
        actualDuration: 5,
        baseDuration: 6,
        startTime: 10,
        commitTime: 18,
      },
      { getClient: () => client, timeOrigin: 0 },
    );
    expect(recordChildSpan).toHaveBeenCalledWith(
      'ui.render',
      expect.objectContaining({ description: 'Page', startTimestampMs: 10, endTimestampMs: 18 }),
    );
    const [, opts] = recordChildSpan.mock.calls[0] as [string, Record<string, unknown>];
    // ABSENT, not present-and-undefined: `{ 'ui.render_source': undefined }` is not a legal span attribute
    // and would be carried into the protocol as one, so `toBeUndefined()` is too weak here.
    expect(opts.attributes).not.toHaveProperty('ui.render_source');
  });
});

describe('withBugseeProfiler', () => {
  const Wrapped: ComponentType<{ label: string }> = () => null;

  it('wraps a component in a BugseeProfiler with the given id, forwarding props', () => {
    const Hoc = withBugseeProfiler(Wrapped, 'MyView');
    const element = (Hoc as (p: { label: string }) => ReactElement)({ label: 'hi' });
    expect(element.type).toBe(BugseeProfiler); // the outer element is the profiler wrapper
    expect(element.props.id).toBe('MyView');
    const child = element.props.children as ReactElement;
    expect(child.type).toBe(Wrapped);
    expect(child.props).toEqual({ label: 'hi' });
  });

  // Round 22: the options were spread raw on every render.
  it('a revoked Proxy is no options: wrapping and rendering never throw', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const Hoc = withBugseeProfiler(Wrapped, 'MyView', proxy as never);
    const element = (Hoc as (p: { label: string }) => ReactElement)({ label: 'hi' });
    expect(element.props).toEqual({ id: 'MyView', children: expect.anything() });
  });

  it('an options CLASS: its #private-backed getters reach the profiler as plain props', () => {
    const getClient = () => undefined;
    class Options {
      readonly #getClient = getClient;
      get getClient() {
        return this.#getClient;
      }
    }
    const Hoc = withBugseeProfiler(Wrapped, 'MyView', new Options() as never);
    const element = (Hoc as (p: { label: string }) => ReactElement)({ label: 'hi' });
    expect(element.props.getClient).toBe(getClient);
  });

  it('derives the profiler id from displayName, then name, then "Component"', () => {
    function Panel(): ReactNode {
      return null;
    }
    expect(
      ((withBugseeProfiler(Panel) as (p: object) => ReactElement)({}) as ReactElement).props.id,
    ).toBe('Panel'); // function name

    const Named: ComponentType = () => null;
    Named.displayName = 'NamedView';
    expect(((withBugseeProfiler(Named) as () => ReactElement)() as ReactElement).props.id).toBe(
      'NamedView',
    ); // displayName wins

    const anon = withBugseeProfiler((() => null) as ComponentType);
    expect(((anon as () => ReactElement)() as ReactElement).props.id).toBe('Component'); // fallback
  });

  it('names the wrapper for React DevTools, from the resolved profiler id', () => {
    // The displayName is what a developer sees in the component tree; an HOC that renders as an anonymous
    // wrapper is exactly the thing displayName exists to prevent.
    const Named: ComponentType = () => null;
    Named.displayName = 'NamedView';
    expect((withBugseeProfiler(Wrapped, 'MyView') as ComponentType).displayName).toBe(
      'withBugseeProfiler(MyView)',
    );
    expect((withBugseeProfiler(Named) as ComponentType).displayName).toBe(
      'withBugseeProfiler(NamedView)',
    );
    expect((withBugseeProfiler((() => null) as ComponentType) as ComponentType).displayName).toBe(
      'withBugseeProfiler(Component)',
    );
  });

  it('forwards the wrapped component props through', () => {
    const Hoc = withBugseeProfiler(Wrapped, 'X');
    const el = (Hoc as (p: { label: string }) => ReactElement)({ label: 'z' });
    expect((el.props.children as ReactElement).props).toEqual({ label: 'z' });
  });
});

// WAVE 4.6 — the production caveat, pinned as a contract rather than left in prose.
//
// React disables `<Profiler>` in a standard production build, so `<BugseeProfiler>` records ZERO spans in
// the build customers ship. The SDK cannot change that — it depends on which `react-dom` the APP bundles —
// so the resolution is an honest, discoverable escape hatch: `recordReactRenderSpan` is React-free and
// takes plain numbers, so an app can feed it from `react-dom/profiling` or from timings it already has.
// These tests exist so that escape hatch cannot be removed or made React-dependent without failing.
describe('the production escape hatch', () => {
  it('recordReactRenderSpan works with NO React involved at all', () => {
    const recordChildSpan = vi.fn();
    const client = {
      ext: () => ({ getActiveSpan: () => ({ recordChildSpan }) }),
    } as unknown as Bugsee;
    recordReactRenderSpan(
      {
        id: 'Checkout',
        phase: 'update',
        actualDuration: 12,
        baseDuration: 9,
        startTime: 100,
        commitTime: 112,
      },
      { getClient: () => client, timeOrigin: 0 },
    );
    expect(recordChildSpan).toHaveBeenCalled();
  });

  it('takes plain numbers — no Profiler payload object required', () => {
    // The property that makes the escape hatch usable from a non-React timing source.
    expect(recordReactRenderSpan.length).toBeGreaterThanOrEqual(1);
    expect(() =>
      recordReactRenderSpan(
        {
          id: 'X',
          phase: 'mount',
          actualDuration: 1,
          baseDuration: 1,
          startTime: 0,
          commitTime: 1,
        },
        { getClient: () => undefined },
      ),
    ).not.toThrow();
  });
});

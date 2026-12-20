import type { TraceProducer } from '@bugsee/capture';
import { PressureTracker } from '@bugsee/trackers/browser';
import { describe, expect, it, vi } from 'vitest';
import {
  browserTraceEnvFrom,
  CpuPressureProducer,
  createBrowserSystemTraceProducers,
} from './trace-producers';

type Row = { name: string; value: unknown };
type Cb = (r: Array<{ source: string; state: string; time: number }>) => void;

function mkPressure(observe: () => Promise<void> = () => Promise.resolve()) {
  const instances: Array<{
    cb: Cb;
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const Ctor = class {
    observe = vi.fn(observe);
    disconnect = vi.fn();
    constructor(public cb: Cb) {
      instances.push(this);
    }
  };
  return { Ctor, instances };
}
const start = (p: TraceProducer) => {
  const out: Row[] = [];
  p.start({ emit: (name: string, value: unknown) => void out.push({ name, value }) });
  return out;
};
const rec = (state: string) => [{ source: 'cpu', state, time: 1 }];

describe('CpuPressureProducer (thermal_state from the Compute Pressure API)', () => {
  it('writes the SAME wire ints Electron writes for the four states, unheld (plain emit each delivery)', () => {
    const { Ctor, instances } = mkPressure();
    const p = new CpuPressureProducer(new PressureTracker({ PressureObserver: Ctor as never }));
    const out = start(p);
    for (const s of ['nominal', 'fair', 'serious', 'critical', 'critical'])
      instances[0]?.cb(rec(s));
    expect(out).toEqual([
      { name: 'thermal_state', value: 0 },
      { name: 'thermal_state', value: 1 },
      { name: 'thermal_state', value: 2 },
      { name: 'thermal_state', value: 3 },
      { name: 'thermal_state', value: 3 },
    ]);
  });

  it('sampleNow re-states the last record ONLY while the document is visible and focused', () => {
    const doc = { visibilityState: 'visible', hasFocus: (): boolean => true };
    const { Ctor, instances } = mkPressure();
    const p = new CpuPressureProducer(
      new PressureTracker({ PressureObserver: Ctor as never, document: doc }),
    );
    const out = start(p);
    p.sampleNow();
    expect(out).toEqual([]); // nothing before the first record
    instances[0]?.cb(rec('serious'));
    p.sampleNow();
    expect(out).toEqual([
      { name: 'thermal_state', value: 2 },
      { name: 'thermal_state', value: 2 },
    ]);
    doc.visibilityState = 'hidden'; // a past event now: not re-written as current
    p.sampleNow();
    expect(out).toHaveLength(2);
  });

  it('stop disconnects the observer and stops writing; a rejected observe() writes nothing', async () => {
    const { Ctor, instances } = mkPressure();
    const p = new CpuPressureProducer(new PressureTracker({ PressureObserver: Ctor as never }));
    const out = start(p);
    p.stop();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    instances[0]?.cb(rec('critical'));
    expect(out).toEqual([]);

    const bad = mkPressure(() => Promise.reject(new Error('NotAllowedError')));
    const onError = vi.fn();
    const q = new CpuPressureProducer(
      new PressureTracker({ PressureObserver: bad.Ctor as never }, onError),
    );
    expect(start(q)).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('createBrowserSystemTraceProducers: PressureObserver wiring', () => {
  it('builds the producer only when the window has a PressureObserver, from that window', () => {
    const { Ctor, instances } = mkPressure();
    const win = { PressureObserver: Ctor };
    const withApi = createBrowserSystemTraceProducers(browserTraceEnvFrom(win, undefined)).filter(
      (p) => p instanceof CpuPressureProducer,
    );
    expect(withApi).toHaveLength(1);
    const out = start(withApi[0] as TraceProducer);
    instances[0]?.cb(rec('fair'));
    expect(out).toEqual([{ name: 'thermal_state', value: 1 }]);

    const without = createBrowserSystemTraceProducers(browserTraceEnvFrom({}, undefined));
    expect(without.some((p) => p instanceof CpuPressureProducer)).toBe(false);
    const notCtor = createBrowserSystemTraceProducers(
      browserTraceEnvFrom({ PressureObserver: 'nope' }, undefined),
    );
    expect(notCtor.some((p) => p instanceof CpuPressureProducer)).toBe(false);
  });

  it('producers built twice from one window share ONE observer', () => {
    const { Ctor, instances } = mkPressure();
    const env = browserTraceEnvFrom({ PressureObserver: Ctor }, undefined);
    const mk = () =>
      createBrowserSystemTraceProducers(env).filter(
        (p) => p instanceof CpuPressureProducer,
      )[0] as TraceProducer;
    const a = mk();
    const b = mk();
    start(a);
    start(b);
    expect(instances).toHaveLength(1);
  });

  it('feeds the launch document to the tracker, so sampleNow is gated on its visibility and focus', () => {
    const { Ctor, instances } = mkPressure();
    const doc = { visibilityState: 'visible', hasFocus: () => false };
    const p = createBrowserSystemTraceProducers(
      browserTraceEnvFrom({ PressureObserver: Ctor }, doc),
    ).filter((x) => x instanceof CpuPressureProducer)[0] as TraceProducer;
    const out = start(p);
    instances[0]?.cb(rec('fair'));
    p.sampleNow?.();
    expect(out).toHaveLength(1); // unfocused: the live record only
    doc.hasFocus = () => true;
    p.sampleNow?.();
    expect(out).toHaveLength(2);
  });

  it('feeds the launch window to the tracker: a blur stops sampleNow re-stating until a new record', () => {
    const { Ctor, instances } = mkPressure();
    const listeners = new Map<string, () => void>();
    const win = {
      PressureObserver: Ctor,
      addEventListener: (t: string, f: () => void) => void listeners.set(t, f),
      removeEventListener: (t: string) => void listeners.delete(t),
    };
    const doc = { visibilityState: 'visible', hasFocus: (): boolean => true };
    const p = createBrowserSystemTraceProducers(browserTraceEnvFrom(win, doc)).filter(
      (x) => x instanceof CpuPressureProducer,
    )[0] as TraceProducer;
    const out = start(p);
    instances[0]?.cb(rec('fair'));
    listeners.get('blur')?.();
    p.sampleNow?.();
    expect(out).toHaveLength(1);
    instances[0]?.cb(rec('fair'));
    p.sampleNow?.();
    expect(out).toHaveLength(3);
  });

  it('hands the launch error reporter to the tracker (a throwing constructor reaches it)', () => {
    const onError = vi.fn();
    const Boom = class {
      constructor() {
        throw new Error('ctor');
      }
    };
    const p = createBrowserSystemTraceProducers(
      browserTraceEnvFrom({ PressureObserver: Boom }, undefined),
      onError,
    ).filter((x) => x instanceof CpuPressureProducer)[0] as TraceProducer;
    start(p);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('is omitted with sensors: false', () => {
    const { Ctor } = mkPressure();
    const ps = createBrowserSystemTraceProducers({
      ...browserTraceEnvFrom({ PressureObserver: Ctor }, undefined),
      sensors: false,
    });
    expect(ps.some((p) => p instanceof CpuPressureProducer)).toBe(false);
  });
});

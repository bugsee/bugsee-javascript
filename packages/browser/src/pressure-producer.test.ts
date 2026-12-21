import type { TraceProducer } from '@bugsee/capture';
import { PressureTracker } from '@bugsee/trackers/browser';
import { describe, expect, it, vi } from 'vitest';
import { CpuPressureProducer, createCpuPressureProducers } from './pressure-producer';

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

describe('CpuPressureProducer (cpu_pressure from the Compute Pressure API)', () => {
  it('writes the four state strings as given under cpu_pressure (never thermal_state), unheld (plain emit each delivery)', () => {
    const { Ctor, instances } = mkPressure();
    const p = new CpuPressureProducer(new PressureTracker({ PressureObserver: Ctor as never }));
    const out = start(p);
    for (const s of ['nominal', 'fair', 'serious', 'critical', 'critical'])
      instances[0]?.cb(rec(s));
    expect(out).toEqual([
      { name: 'cpu_pressure', value: 'nominal' },
      { name: 'cpu_pressure', value: 'fair' },
      { name: 'cpu_pressure', value: 'serious' },
      { name: 'cpu_pressure', value: 'critical' },
      { name: 'cpu_pressure', value: 'critical' },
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
      { name: 'cpu_pressure', value: 'serious' },
      { name: 'cpu_pressure', value: 'serious' },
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

const one = (producers: TraceProducer[]): TraceProducer => producers[0] as TraceProducer;

describe('createCpuPressureProducers', () => {
  it('builds the producer only for a window with a PressureObserver function, from that window', () => {
    const { Ctor, instances } = mkPressure();
    const withApi = createCpuPressureProducers({ PressureObserver: Ctor }, undefined);
    expect(withApi).toHaveLength(1);
    expect(withApi[0]).toBeInstanceOf(CpuPressureProducer);
    const out = start(one(withApi));
    instances[0]?.cb(rec('fair'));
    expect(out).toEqual([{ name: 'cpu_pressure', value: 'fair' }]);

    expect(createCpuPressureProducers({}, undefined)).toEqual([]);
    expect(createCpuPressureProducers({ PressureObserver: 'nope' }, undefined)).toEqual([]);
  });

  it('a throwing window getter is reported and yields no producer', () => {
    const onError = vi.fn();
    const hostile = {
      get PressureObserver(): unknown {
        throw new Error('torn down');
      },
    };
    expect(createCpuPressureProducers(hostile, undefined, onError)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('producers built twice from one window share ONE observer', () => {
    const { Ctor, instances } = mkPressure();
    const win = { PressureObserver: Ctor };
    start(one(createCpuPressureProducers(win, undefined)));
    start(one(createCpuPressureProducers(win, undefined)));
    expect(instances).toHaveLength(1);
  });

  it('feeds the launch document to the tracker, so sampleNow is gated on its visibility and focus', () => {
    const { Ctor, instances } = mkPressure();
    const doc = { visibilityState: 'visible', hasFocus: (): boolean => false };
    const p = one(createCpuPressureProducers({ PressureObserver: Ctor }, doc));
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
    const p = one(createCpuPressureProducers(win, doc));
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
    start(one(createCpuPressureProducers({ PressureObserver: Boom }, undefined, onError)));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

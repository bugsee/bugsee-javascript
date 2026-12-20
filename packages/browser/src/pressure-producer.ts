import { type TraceProducer, TraceProducerBase } from '@bugsee/capture';
import { TraceName, thermalStateWire } from '@bugsee/protocol';
import {
  type PressureEnv,
  type PressureObserverCtor,
  type PressureState,
  type PressureTracker,
  pressureTrackerFor,
} from '@bugsee/trackers/browser';
import { hostRead } from './host-global';

// Kept in its OWN module (not in trace-producers.ts) so that only the browser launch pulls it in: a WebView never writes
// `thermal_state` (the native host owns it) and its injectable bundle ships fixed inside a native binary, where size matters.

/**
 * `thermal_state` from the Compute Pressure API (Chromium 125+ desktop): the user agent's CPU pressure summary
 * (`nominal` / `fair` / `serious` / `critical`, which folds in thermal throttling) mapped through the SAME wire table
 * Electron uses (`thermalStateWire`, one definition in `@bugsee/protocol`), so the viewer reads either source alike.
 * SAMPLED, never held (spec: a state the source stops reporting leaves a gap, not a frozen line): written once per
 * delivery (the last valid record of the batch). The user agent delivers records only to a frame that has focus, so a
 * background tab normally writes nothing. Absent API, a rejected `observe()` (permissions policy `compute-pressure`; an
 * insecure page has no API at all) or no record yet: no trace. No permission prompt exists for this API and none is ever
 * requested.
 * The API reports state CHANGES, so a steady state could age out of the recording window. `sampleNow` therefore re-states
 * the last record at report time, but ONLY while the document is visible and focused and no blur / visibility change
 * happened since the last record (`currentLive`): otherwise it is a past event (nothing is delivered while hidden) and
 * presenting it as current would be wrong, so nothing is written.
 */
export class CpuPressureProducer extends TraceProducerBase {
  readonly name = 'cpu-pressure';
  readonly #tracker: PressureTracker;
  #off: (() => void) | undefined;

  constructor(tracker: PressureTracker) {
    super();
    this.#tracker = tracker;
  }

  protected onStart(): void {
    this.#off = this.#tracker.on('state', (e) => this.poll(() => this.#publish(e.state)));
  }

  sampleNow(): void {
    const cur = this.#tracker.currentLive();
    if (cur !== undefined) this.poll(() => this.#publish(cur));
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = undefined;
  }

  #publish(state: PressureState): void {
    const wire = thermalStateWire(state);
    if (wire !== undefined) this.emit(TraceName.THERMAL_STATE, wire);
  }
}

/**
 * The `thermal_state` producer for a launch, from ONE window (+ its document): `[]` where that window has no
 * `PressureObserver` (Firefox, Safari, Android Chrome, an insecure page, a worker). Every host read is guarded.
 */
export function createCpuPressureProducers(
  source: object,
  document: PressureEnv['document'],
  onError?: (error: unknown) => void,
): TraceProducer[] {
  const Ctor = hostRead(() => (source as { PressureObserver?: unknown }).PressureObserver, onError);
  if (typeof Ctor !== 'function') return [];
  return [
    new CpuPressureProducer(
      pressureTrackerFor(
        {
          window: source as NonNullable<PressureEnv['window']>,
          ...(document !== undefined ? { document } : {}),
          PressureObserver: Ctor as PressureObserverCtor,
        },
        onError,
      ),
    ),
  ];
}

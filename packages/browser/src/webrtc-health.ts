import { type TraceProducer, TraceProducerBase } from '@bugsee/capture';
import {
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type Scheduler,
} from '@bugsee/core';
import { BugseeOption, TraceName } from '@bugsee/protocol';
import type {
  WebRtcIceError,
  WebRtcSample,
  WebRtcSource,
  WebRtcStateChange,
} from './webrtc-source';

// The two consumers of the WebRTC source (opt-in `captureWebRtc`): connection / ICE breadcrumbs, and the four `webrtc_*`
// traces. Their own module so that only the browser launch pulls them in (a WebView bundle ships fixed in a native binary).

/** The stats poll period. */
export const WEBRTC_STATS_INTERVAL_MS = 5000;
/** At most this many breadcrumbs of each kind (state, ICE error) per {@link WINDOW_MS}; the rest are counted and reported on the next one. */
const MAX_PER_WINDOW = 20;
const WINDOW_MS = 10_000;

export function webRtcStateBreadcrumb(change: WebRtcStateChange, dropped = 0): BreadcrumbInput {
  const bad = change.state === 'failed' || change.state === 'disconnected';
  return {
    type: 'system',
    category: change.kind === 'peer' ? 'webrtc.connection' : 'webrtc.ice',
    level: bad ? 'warning' : 'info',
    message: `WebRTC ${change.kind === 'peer' ? 'peer' : 'ICE'} connection ${change.state}`,
    data: { state: change.state, ...(dropped > 0 ? { suppressed: dropped } : {}) },
  };
}

export function webRtcIceErrorBreadcrumb(error: WebRtcIceError, dropped = 0): BreadcrumbInput {
  return {
    type: 'system',
    category: 'webrtc.ice_error',
    level: 'warning',
    message: `WebRTC ICE candidate error${error.errorCode !== undefined ? ` ${error.errorCode}` : ''}`,
    data: { ...error, ...(dropped > 0 ? { suppressed: dropped } : {}) },
  };
}

interface Budget {
  windowStart: number;
  sent: number;
  dropped: number;
}

class WebRtcBreadcrumbProvider extends CaptureProviderBase {
  readonly name = 'webrtc-breadcrumbs';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: WebRtcSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #now: () => number;
  #offs: Array<() => void> = [];
  /** Separate budgets: a burst of `icecandidateerror` (one per failing server per gather) must not eat the state transitions. */
  readonly #budgets: Record<'state' | 'iceerror', Budget> = {
    state: { windowStart: 0, sent: 0, dropped: 0 },
    iceerror: { windowStart: 0, sent: 0, dropped: 0 },
  };

  constructor(
    source: WebRtcSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    now: () => number,
  ) {
    super();
    this.#source = source;
    this.#sink = sink;
    this.#now = now;
  }

  protected onStart(): void {
    for (const budget of [this.#budgets.state, this.#budgets.iceerror]) {
      budget.windowStart = 0;
      budget.sent = 0;
      budget.dropped = 0;
    }
    this.#offs = [
      this.#source.on('state', (change) =>
        this.#send(this.#budgets.state, (d) => webRtcStateBreadcrumb(change, d)),
      ),
      this.#source.on('iceerror', (error) =>
        this.#send(this.#budgets.iceerror, (d) => webRtcIceErrorBreadcrumb(error, d)),
      ),
    ];
  }

  protected override onStop(): void {
    for (const off of this.#offs) off();
    this.#offs = [];
  }

  #send(budget: Budget, build: (dropped: number) => BreadcrumbInput): void {
    const at = this.#now();
    if (budget.sent === 0 || at - budget.windowStart >= WINDOW_MS) {
      budget.windowStart = at;
      budget.sent = 0;
    }
    if (budget.sent >= MAX_PER_WINDOW) {
      budget.dropped += 1;
      return;
    }
    budget.sent += 1;
    const dropped = budget.dropped;
    budget.dropped = 0;
    this.#sink(build(dropped));
  }
}

export function createWebRtcBreadcrumbProvider(
  source: WebRtcSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  now: () => number = () => Date.now(),
): CaptureProvider {
  return new WebRtcBreadcrumbProvider(source, sink, now);
}

const globalTimers = globalThis as unknown as {
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

/**
 * `webrtc_rtt_ms`, `webrtc_packet_loss_pct`, `webrtc_jitter_ms` and `webrtc_outgoing_bitrate_bps`: sampled every
 * {@link WEBRTC_STATS_INTERVAL_MS} (and once when a connection becomes `connected`) while at least one tracked connection is
 * connected. A stat nothing reported is omitted, never written as `0`; no connected connection leaves a gap. Not held.
 */
export class WebRtcStatsProducer extends TraceProducerBase {
  readonly name = 'webrtc-stats';
  readonly #source: WebRtcSource;
  readonly #scheduler: Scheduler;
  #timer: unknown;
  #off: (() => void) | undefined;
  #busy = false;
  /** A sample was asked for while one was in flight (a connection just became `connected`): one follow-up runs after it. */
  #again = false;

  constructor(source: WebRtcSource, scheduler?: Scheduler) {
    super();
    this.#source = source;
    this.#scheduler = scheduler ?? {
      setInterval: (cb, ms) => globalTimers.setInterval(cb, ms),
      clearInterval: (handle) => globalTimers.clearInterval(handle),
    };
  }

  protected onStart(): void {
    this.#off = this.#source.on('state', (change) => {
      if (change.kind === 'peer' && change.state === 'connected') void this.#sample();
    });
    this.#timer = this.#scheduler.setInterval(() => void this.#sample(), WEBRTC_STATS_INTERVAL_MS);
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = undefined;
    this.#scheduler.clearInterval(this.#timer);
    this.#timer = undefined;
    this.#again = false;
  }

  async #sample(): Promise<void> {
    if (this.#busy) {
      this.#again = true;
      return;
    }
    this.#busy = true;
    try {
      const sample = await this.#source.sample();
      if (sample !== undefined) this.poll(() => this.#publish(sample));
    } catch {
      // a failed read leaves a gap
    } finally {
      this.#busy = false;
      if (this.#again) {
        this.#again = false;
        void this.#sample();
      }
    }
  }

  #publish(s: WebRtcSample): void {
    if (s.rttMs !== undefined) this.emit(TraceName.WEBRTC_RTT_MS, s.rttMs);
    if (s.lossPct !== undefined) this.emit(TraceName.WEBRTC_PACKET_LOSS_PCT, s.lossPct);
    if (s.jitterMs !== undefined) this.emit(TraceName.WEBRTC_JITTER_MS, s.jitterMs);
    if (s.outgoingBitrateBps !== undefined) {
      this.emit(TraceName.WEBRTC_OUTGOING_BITRATE_BPS, s.outgoingBitrateBps);
    }
  }
}

export function createWebRtcStatsProducer(
  source: WebRtcSource,
  scheduler?: Scheduler,
): TraceProducer {
  return new WebRtcStatsProducer(source, scheduler);
}

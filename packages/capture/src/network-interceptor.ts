import { type Interceptor, InterceptorBase } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import type { NetworkSource } from './network-provider';
import type { RequestDecoratable, RequestDecorator } from './request-decorator';

const isDecoratable = (source: NetworkSource): source is NetworkSource & RequestDecoratable =>
  typeof (source as Partial<RequestDecoratable>).addRequestDecorator === 'function';

// Umbrella network SOURCE: a composite interceptor that aggregates the per-mechanism
// network interceptors (fetch/xhr/ws/sse/webtransport) into ONE subscribable stream — so a consumer
// (the networkProvider, APM, user code) subscribes ONCE for ALL network events instead of to N
// sources. Each NetworkEvent carries a unique id + sequence, so a subscriber can still pick out a
// specific request/connection or correlate its before/complete/error events.
//
// It is itself listenable (InterceptorBase): on activate it subscribes (onAny) to each sub-source and
// re-emits their events; on deactivate it unsubscribes. Because subscribing drives a sub's
// subscriber-presence activation, subscribing to the umbrella transitively activates every sub (and
// the last unsubscribe deactivates them) — one subscription point with a full activation cascade.

class NetworkInterceptor
  extends InterceptorBase<Record<NetworkStage, NetworkEvent>>
  implements RequestDecoratable
{
  readonly name = 'network';
  readonly #sources: readonly NetworkSource[];
  #offs: Array<(() => void) | undefined> = [];
  /** Sources the host switched off at runtime: not subscribed (so an idle leaf unpatches its runtime hook). */
  readonly #disabled = new Set<NetworkSource>();
  #active = false;
  /** Moves on at every deactivation, so an activation loop that was running across one stops instead of subscribing more leaves. */
  #epoch = 0;
  /** Leaves whose subscription call has not returned yet. */
  readonly #subscribing = new Set<number>();

  constructor(sources: readonly NetworkSource[]) {
    super();
    this.#sources = sources;
  }

  /** Register a request decorator on every request-sending leaf (fetch/xhr); returns a combined
   *  unsubscribe. Leaves that don't send decoratable requests (ws/sse/webtransport) are skipped. */
  addRequestDecorator(decorator: RequestDecorator): () => void {
    const offs = this.#sources
      .filter(isDecoratable)
      .map((source) => source.addRequestDecorator(decorator));
    return () => {
      for (const off of offs) {
        off();
      }
    };
  }

  /**
   * Turn one leaf off or on while the umbrella is running. Off unsubscribes it: a leaf nobody listens to restores the runtime
   * hook it patched, unless a page library wrapped over it since (the interceptor STOPS, it is not merely filtered; see `OwnedHook`). Before activation it only records the choice. A source
   * that is not one of this umbrella's is ignored.
   */
  setSourceEnabled(source: NetworkSource, enabled: boolean): void {
    const index = this.#sources.indexOf(source);
    if (index < 0) {
      return;
    }
    if (enabled) {
      this.#disabled.delete(source);
    } else {
      this.#disabled.add(source);
    }
    if (!this.#active) {
      return; // not active: onActivate reads the set
    }
    if (enabled) {
      this.#ensure(index);
      return;
    }
    const live = this.#offs[index];
    if (live !== undefined) {
      this.#offs[index] = undefined; // first: a release that throws must not leave a stale handle that blocks the next switch-on
      live();
    }
  }

  /**
   * Subscribe leaf `index` unless it is disabled, already subscribed, or being subscribed right now (a leaf that emits while it
   * subscribes can switch leaves from inside its own listener). A handle that comes back when nobody wants it any more is released
   * instead of stored.
   */
  #ensure(index: number): void {
    const source = this.#sources[index] as NetworkSource;
    if (
      this.#disabled.has(source) ||
      this.#offs[index] !== undefined ||
      this.#subscribing.has(index)
    ) {
      return;
    }
    this.#subscribing.add(index);
    let off: () => void;
    try {
      off = this.#subscribe(source);
    } finally {
      this.#subscribing.delete(index);
    }
    // Released when nothing wants it any more: the umbrella went idle, or the leaf was switched off meanwhile. Otherwise it is
    // adopted, also when the umbrella was deactivated and re-activated from inside this very subscribe (the re-activation skipped
    // this leaf because it was in flight).
    if (!this.#active || this.#disabled.has(source)) {
      off();
      return;
    }
    this.#offs[index] = off;
  }

  #subscribe(source: NetworkSource): () => void {
    return source.onAny((stage, event) => {
      this.emit(stage, event);
    });
  }

  protected onActivate(): void {
    // A leaf that throws leaves the already-subscribed ones in `#offs`: the base class's rollback (onDeactivate) releases them.
    this.#active = true;
    this.#offs = this.#sources.map(() => undefined);
    const epoch = this.#epoch;
    for (let index = 0; index < this.#sources.length; index++) {
      if (epoch !== this.#epoch) {
        return; // deactivated from inside a leaf's own listener: nothing more to subscribe
      }
      this.#ensure(index);
    }
  }

  protected override onDeactivate(): void {
    this.#active = false;
    this.#epoch++;
    // Release EVERY leaf even when one release throws (the others would keep their forwarders and runtime hooks), then rethrow the first.
    const offs = this.#offs;
    this.#offs = [];
    let failure: { error: unknown } | undefined;
    for (const off of offs) {
      try {
        off?.();
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure !== undefined) {
      throw failure.error;
    }
  }
}

/** The umbrella, with per-leaf runtime switching (see {@link NetworkInterceptor.setSourceEnabled}). */
export type SwitchableNetworkInterceptor = Interceptor<Record<NetworkStage, NetworkEvent>> &
  RequestDecoratable & { setSourceEnabled(source: NetworkSource, enabled: boolean): void };

export function createNetworkInterceptor(
  ...sources: NetworkSource[]
): SwitchableNetworkInterceptor {
  return new NetworkInterceptor(sources);
}

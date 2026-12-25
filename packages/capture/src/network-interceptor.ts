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
   * hook it patched (the interceptor STOPS, it is not merely filtered). Before activation it only records the choice. A source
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
    if (this.#offs.length === 0) {
      return; // not active: onActivate reads the set
    }
    const live = this.#offs[index];
    if (enabled && live === undefined) {
      this.#offs[index] = this.#subscribe(source);
    } else if (!enabled && live !== undefined) {
      this.#offs[index] = undefined; // first: a release that throws must not leave a stale handle that blocks the next switch-on
      live();
    }
  }

  #subscribe(source: NetworkSource): () => void {
    return source.onAny((stage, event) => {
      this.emit(stage, event);
    });
  }

  protected onActivate(): void {
    // Published only once every leaf is subscribed (a reentrant `setSourceEnabled` from a leaf that emits while subscribing sees an
    // inactive umbrella and cannot double-subscribe). When a leaf throws, the ones already subscribed are released here, since the
    // base class's rollback only sees the published list.
    const offs: Array<(() => void) | undefined> = [];
    try {
      for (const source of this.#sources) {
        offs.push(this.#disabled.has(source) ? undefined : this.#subscribe(source));
      }
      // A leaf that emitted while it subscribed may have switched a leaf (recorded in `#disabled`, which the loop above had already
      // read for it): apply what was recorded before publishing.
      this.#sources.forEach((source, index) => {
        const live = offs[index];
        if (live !== undefined && this.#disabled.has(source)) {
          offs[index] = undefined; // first: a release that throws must not leave a stale handle
          live();
        } else if (live === undefined && !this.#disabled.has(source)) {
          offs[index] = this.#subscribe(source);
        }
      });
    } catch (error) {
      for (const off of offs) {
        try {
          off?.();
        } catch {
          // the activation failure is the one reported
        }
      }
      throw error;
    }
    this.#offs = offs;
  }

  protected override onDeactivate(): void {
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

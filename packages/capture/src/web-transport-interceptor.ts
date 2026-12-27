import { type Interceptor, InterceptorBase, markSdkWrapper } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { OwnedHook } from './owned-hook';
import { throwingBase } from './wrapper-probe';

// WebTransport capture SOURCE. WebTransport is browser + Deno, so the wrap installs
// only when it exists. Each session is instrumented at creation by replacing the constructor with a
// thin subclass; one id+sequence per session. WebTransport exposes lifecycle as PROMISES rather than
// events: `ready` resolves when the session opens (→ open) or rejects on failure (→ error); `closed`
// resolves on a clean close (→ close) or rejects on an error close (→ close with a reason). Coarse
// session-level capture only — per-stream / per-datagram data is deferred (the equivalent of body
// capture). Installed only while ACTIVE; slots into the NetworkInterceptor umbrella.

type WTInstance = {
  ready: Promise<unknown>;
  closed: Promise<unknown>;
};
type WTConstructor = new (url: string, options?: unknown) => WTInstance;

/** A read/replace handle for the WebTransport constructor — the global by default, or a custom impl. */
export interface WebTransportTarget {
  get(): WTConstructor | undefined;
  set(ctor: WTConstructor): void;
}

const globalWtTarget: WebTransportTarget = {
  get: () => (globalThis as unknown as { WebTransport?: WTConstructor }).WebTransport,
  set: (ctor) => {
    (globalThis as unknown as { WebTransport?: WTConstructor }).WebTransport = ctor;
  },
};

interface WtState {
  id: string;
  url: string;
}

export interface WebTransportInterceptorOptions {
  now?: () => number;
  newId?: () => string;
  target?: WebTransportTarget;
}

class WebTransportInterceptor extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  readonly name = 'webtransport';
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #target: WebTransportTarget;
  readonly #hook: OwnedHook<WTConstructor>;
  #counter = 0;

  constructor(options: WebTransportInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `t${this.#counter}`;
      });
    this.#target = options.target ?? globalWtTarget;
    this.#hook = new OwnedHook<WTConstructor>(
      () => this.#target.get(),
      (ctor) => this.#target.set(ctor),
      (value): value is WTConstructor => value !== undefined,
    );
  }

  protected onActivate(): void {
    if (!this.#hook.attach((original) => this.#subclass(original))) {
      return;
    }
    // The constructor's `super(...)` (a URL the browser refuses): the SDK's frame, never the grouping location.
    const quiet = (run: () => void): void => this.silently(run); // for a probe taken later, too (#922)
    quiet(() =>
      markSdkWrapper(
        (thrower) => new (this.#subclass(throwingBase<WTConstructor>(thrower)))('about:blank'),
        quiet,
      ),
    );
  }

  #subclass(original: WTConstructor): WTConstructor {
    const self = this;
    return class extends original {
      constructor(url: string, options?: unknown) {
        super(url, options);
        if (!self.inert) {
          self.#instrument(this, String(url)); // released but left installed by a page library: a plain subclass
        }
      }
    };
  }

  protected override onDeactivate(): void {
    this.#hook.detach(); // only restores while our subclass is still the installed constructor (see OwnedHook)
  }

  #event(state: WtState, type: NetworkStage, extra: Partial<NetworkEvent> = {}): NetworkEvent {
    return {
      timestamp: this.#now(),
      id: state.id,
      sequence: state.id,
      mechanism: 'webtransport',
      url: state.url,
      method: 'CONNECT',
      type,
      ...extra,
    };
  }

  #instrument(session: WTInstance, url: string): void {
    const state: WtState = { id: this.#newId(), url };
    this.emit('before', this.#event(state, 'before'));
    session.ready.then(
      () => this.emit('open', this.#event(state, 'open')),
      () => this.emit('error', this.#event(state, 'error', { customError: 'webtransport failed' })),
    );
    session.closed.then(
      () => this.emit('close', this.#event(state, 'close')),
      () => this.emit('close', this.#event(state, 'close', { reason: 'error' })),
    );
  }
}

export function createWebTransportInterceptor(
  options?: WebTransportInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> {
  return new WebTransportInterceptor(options);
}

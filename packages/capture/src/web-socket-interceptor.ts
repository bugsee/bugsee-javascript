import { type Interceptor, InterceptorBase, markSdkWrapper } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { OwnedHook } from './owned-hook';
import { throwingBase } from './wrapper-probe';

// WebSocket capture SOURCE. global WebSocket is broadly available (browser/workers/
// Deno/Bun; Node ≥ 22), so the wrap installs only when it exists (availability-detected). Because each
// connection must be instrumented at CREATION, the wrap replaces the constructor with a thin subclass:
// its constructor calls through, assigns a per-connection id, emits `before`, and attaches open/message/
// close/error listeners; outbound `send` is wrapped per instance (no prototype mutation). One id+sequence
// per connection ties its events together; each message carries a direction. Metadata-first: frame
// PAYLOADS are deferred (a `message` records direction + timing, not content). Raw events. Installed
// only while ACTIVE (subscriber-presence / start). Slots into the NetworkInterceptor umbrella.

type WSInstance = {
  url: string;
  send(data: unknown): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
};
type WSConstructor = new (url: string, protocols?: unknown) => WSInstance;

/** A read/replace handle for the WebSocket constructor — the global by default, or a custom impl. */
export interface WebSocketTarget {
  get(): WSConstructor | undefined;
  set(ctor: WSConstructor): void;
}

const globalWsTarget: WebSocketTarget = {
  get: () => (globalThis as unknown as { WebSocket?: WSConstructor }).WebSocket,
  set: (ctor) => {
    (globalThis as unknown as { WebSocket?: WSConstructor }).WebSocket = ctor;
  },
};

interface WsState {
  id: string;
  url: string;
}

export interface WebSocketInterceptorOptions {
  now?: () => number;
  newId?: () => string;
  /** Where to read/replace the wrapped WebSocket constructor — the global by default, or a custom impl. */
  target?: WebSocketTarget;
}

class WebSocketInterceptor extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  readonly name = 'websocket';
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #target: WebSocketTarget;
  readonly #hook: OwnedHook<WSConstructor>;
  #counter = 0;

  constructor(options: WebSocketInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `w${this.#counter}`;
      });
    this.#target = options.target ?? globalWsTarget;
    this.#hook = new OwnedHook<WSConstructor>(
      () => this.#target.get(),
      (ctor) => this.#target.set(ctor),
      (value): value is WSConstructor => value !== undefined,
    );
  }

  protected onActivate(): void {
    if (!this.#hook.attach((original) => this.#subclass(original))) {
      return; // no WebSocket in this runtime / target
    }
    // The `super(...)` of the constructor (a URL the browser refuses) and the send wrapper's call (a send before the socket is
    // open) are the top frames of what they throw for the application: the SDK's, never the grouping location.
    const quiet = (run: () => void): void => this.silently(run); // for a probe taken later, too (#922)
    quiet(() => {
      markSdkWrapper(
        (thrower) => new (this.#subclass(throwingBase<WSConstructor>(thrower)))('about:blank'),
        quiet,
      );
      markSdkWrapper(
        (thrower) => this.#wrapSend({ id: '', url: '' }, thrower as never)(undefined),
        quiet,
      );
    });
  }

  #subclass(original: WSConstructor): WSConstructor {
    const self = this;
    return class extends original {
      constructor(url: string, protocols?: unknown) {
        super(url, protocols);
        if (!self.inert) {
          self.#instrument(this, String(url)); // released but left installed by a page library: a plain subclass
        }
      }
    };
  }

  protected override onDeactivate(): void {
    this.#hook.detach(); // only restores while our subclass is still the installed constructor (see OwnedHook)
  }

  #event(state: WsState, type: NetworkStage): NetworkEvent {
    return {
      timestamp: this.#now(),
      id: state.id,
      sequence: state.id,
      mechanism: 'ws',
      url: state.url,
      method: 'GET',
      type,
    };
  }

  #instrument(socket: WSInstance, url: string): void {
    // `state` is captured by the listeners + the send wrap below — one id+url per connection.
    const state: WsState = { id: this.#newId(), url };
    this.emit('before', this.#event(state, 'before'));
    socket.addEventListener('open', () =>
      this.emit('open', { ...this.#event(state, 'open'), event: 'open' }),
    );
    socket.addEventListener('message', () =>
      this.emit('message', { ...this.#event(state, 'message'), direction: 'in', event: 'message' }),
    );
    socket.addEventListener('close', (event) => {
      // Null-safe: the browser always supplies a CloseEvent, but this runs inside the browser's own event
      // dispatch, where a throw would surface in the page rather than costing one entry.
      const e = (event ?? {}) as { code?: number; reason?: string };
      this.emit('close', {
        ...this.#event(state, 'close'),
        event: 'close',
        ...(e.code !== undefined ? { code: e.code } : {}),
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
      });
    });
    socket.addEventListener('error', () =>
      this.emit('error', {
        ...this.#event(state, 'error'),
        customError: 'websocket error',
        event: 'error',
      }),
    );
    // Wrap outbound send on this instance (no prototype mutation): emit a 'message' frame, tagged
    // `event: 'send'` — Android's vocabulary, and the field the viewer reads to tell an outbound frame
    // from an inbound one. Without it every outbound frame rendered as incoming.
    socket.send = this.#wrapSend(state, socket.send.bind(socket));
  }

  #wrapSend(state: WsState, originalSend: (data: unknown) => void): (data: unknown) => void {
    return (data: unknown): void => {
      this.emit('message', { ...this.#event(state, 'message'), direction: 'out', event: 'send' });
      originalSend(data);
    };
  }
}

export function createWebSocketInterceptor(
  options?: WebSocketInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> {
  return new WebSocketInterceptor(options);
}

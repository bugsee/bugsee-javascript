import { type Interceptor, InterceptorBase, markSdkWrapper } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { OwnedHook } from './owned-hook';
import { throwingBase } from './wrapper-probe';

// Server-Sent Events (EventSource) capture SOURCE. EventSource is browser/Deno (and
// Node ≥ very recent), so the wrap installs only when it exists. Each connection is instrumented at
// creation by replacing the constructor with a thin subclass; one id+sequence per connection. SSE is
// read-only (server→client), so every message is direction 'in', with `channel` = the event name.
// close() is a method (no event), so it is wrapped per instance. Metadata-first: message PAYLOADS are
// deferred (a message records direction + event name + timing, not the data). Named events beyond the
// default 'message' channel are a follow-up. Installed only while ACTIVE; slots into the umbrella.

type ESInstance = {
  url: string;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
};
type ESConstructor = new (url: string, init?: unknown) => ESInstance;

/** A read/replace handle for the EventSource constructor — the global by default, or a custom impl. */
export interface SseTarget {
  get(): ESConstructor | undefined;
  set(ctor: ESConstructor): void;
}

const globalSseTarget: SseTarget = {
  get: () => (globalThis as unknown as { EventSource?: ESConstructor }).EventSource,
  set: (ctor) => {
    (globalThis as unknown as { EventSource?: ESConstructor }).EventSource = ctor;
  },
};

interface SseState {
  id: string;
  url: string;
}

export interface SseInterceptorOptions {
  now?: () => number;
  newId?: () => string;
  target?: SseTarget;
}

class SseInterceptor extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  readonly name = 'sse';
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #target: SseTarget;
  readonly #hook: OwnedHook<ESConstructor>;
  #counter = 0;

  constructor(options: SseInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `s${this.#counter}`;
      });
    this.#target = options.target ?? globalSseTarget;
    this.#hook = new OwnedHook<ESConstructor>(
      () => this.#target.get(),
      (ctor) => this.#target.set(ctor),
      (value): value is ESConstructor => value !== undefined,
    );
  }

  protected onActivate(): void {
    if (!this.#hook.attach((original) => this.#subclass(original))) {
      return;
    }
    // The constructor's `super(...)` (a URL the browser refuses) and the close wrapper's call: the SDK's frames, never the grouping
    // location of what they throw for the application.
    const quiet = (run: () => void): void => this.silently(run); // for a probe taken later, too (#922)
    quiet(() => {
      markSdkWrapper(
        (thrower) => new (this.#subclass(throwingBase<ESConstructor>(thrower)))('about:blank'),
        quiet,
      );
      markSdkWrapper((thrower) => this.#wrapClose({ id: '', url: '' }, thrower)(), quiet);
    });
  }

  #subclass(original: ESConstructor): ESConstructor {
    const self = this;
    return class extends original {
      constructor(url: string, init?: unknown) {
        super(url, init);
        if (!self.inert) {
          self.#instrument(this, String(url)); // released but left installed by a page library: a plain subclass
        }
      }
    };
  }

  protected override onDeactivate(): void {
    this.#hook.detach(); // only restores while our subclass is still the installed constructor (see OwnedHook)
  }

  #event(state: SseState, type: NetworkStage, extra: Partial<NetworkEvent> = {}): NetworkEvent {
    return {
      timestamp: this.#now(),
      id: state.id,
      sequence: state.id,
      mechanism: 'sse',
      url: state.url,
      method: 'GET',
      type,
      ...extra,
    };
  }

  #instrument(source: ESInstance, url: string): void {
    const state: SseState = { id: this.#newId(), url };
    this.emit('before', this.#event(state, 'before'));
    source.addEventListener('open', () => this.emit('open', this.#event(state, 'open')));
    source.addEventListener('message', (event) => {
      const channel = (event as { type?: string }).type ?? 'message';
      this.emit('message', this.#event(state, 'message', { direction: 'in', channel }));
    });
    source.addEventListener('error', () =>
      this.emit('error', this.#event(state, 'error', { customError: 'eventsource error' })),
    );
    // close() is a method, not an event — wrap it on this instance to emit a 'close'.
    source.close = this.#wrapClose(state, source.close.bind(source));
  }

  #wrapClose(state: SseState, originalClose: () => void): () => void {
    return (): void => {
      this.emit('close', this.#event(state, 'close'));
      originalClose();
    };
  }
}

export function createSseInterceptor(
  options?: SseInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> {
  return new SseInterceptor(options);
}

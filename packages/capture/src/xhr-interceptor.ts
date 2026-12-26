import { type Interceptor, InterceptorBase, markSdkWrapper } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { JSONStringify, ObjectEntries, ObjectKeys } from '@bugsee/util';
import {
  boundedText,
  hasContentType,
  readSyncRequestBody,
  type SyncBodyRead,
} from './network-body';
import { OwnedHook } from './owned-hook';
import {
  createRequestDecoratorRegistry,
  type RequestDecoratable,
  type RequestDecorator,
  type RequestDecoratorRegistry,
} from './request-decorator';

// XMLHttpRequest capture SOURCE. XHR is browser/electron-renderer only, so the wrap is
// installed only when XMLHttpRequest exists (availability-detected) — on other runtimes onActivate is
// a no-op. Wrapping is done by patching the PROTOTYPE methods (open/setRequestHeader/send) rather than
// replacing the constructor, so existing XHR instances are unaffected; per-instance state lives in a
// WeakMap (no instance pollution). Emits before → complete | error | abort with url/method/headers/
// status/timing, sharing one id+sequence. Metadata-first: bodies deferred. Raw events (the consumer
// sanitizes). Installed only while ACTIVE (subscriber-presence / start, via InterceptorBase).

// XHR lib types aren't available here; reach the relevant surface via minimal structural casts.
type XhrInstance = {
  addEventListener(type: string, listener: () => void): void;
  status: number;
  statusText: string;
  getAllResponseHeaders(): string;
  /** '' | 'text' → responseText is valid; 'json' → response is the parsed value; others → binary/doc. */
  responseType: string;
  /** The response body as text (valid only when responseType is '' or 'text'). */
  responseText: string;
  /** The typed response (used for responseType 'json'). */
  response: unknown;
};
type XhrMethods = {
  open(method: string, url: string, ...rest: unknown[]): unknown;
  send(body?: unknown): unknown;
  setRequestHeader(name: string, value: string): unknown;
};
type XhrConstructor = { prototype: XhrMethods };

/** A read handle for the XMLHttpRequest constructor to wrap — the global by default, or a custom impl. */
export interface XhrTarget {
  get(): XhrConstructor | undefined;
}

const globalXhrTarget: XhrTarget = {
  get: () => (globalThis as unknown as { XMLHttpRequest?: XhrConstructor }).XMLHttpRequest,
};

// Parse getAllResponseHeaders()'s "name: value\r\n…" blob into a record.
const parseResponseHeaders = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of raw.split('\r\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return out;
};

const hasInternalHeader = (headers: Record<string, string>): boolean =>
  ObjectKeys(headers).some((key) => key.toLowerCase() === 'x-bugsee-internal');

interface XhrState {
  method: string;
  url: string;
  headers: Record<string, string>;
  id: string;
  startedAt: number;
}

export interface XhrInterceptorOptions {
  now?: () => number;
  newId?: () => string;
  isInternal?: (url: string, requestHeaders: Record<string, string>) => boolean;
  /** Where to read the wrapped XMLHttpRequest constructor — the global by default, or a custom impl. */
  target?: XhrTarget;
  /** Capture request/response bodies. Default true; off skips reading the response body entirely. */
  captureBodies?: boolean;
  /** Max captured body size in bytes (response over-cap → size_too_large). Default 20480. */
  maxBodyBytes?: number;
}

class XhrInterceptor
  extends InterceptorBase<Record<NetworkStage, NetworkEvent>>
  implements RequestDecoratable
{
  readonly name = 'xhr';
  readonly #decorators: RequestDecoratorRegistry = createRequestDecoratorRegistry();
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #isInternal: (url: string, headers: Record<string, string>) => boolean;
  readonly #target: XhrTarget;
  #captureBodies: boolean;
  #maxBodyBytes: number;
  readonly #state = new WeakMap<object, XhrState>();
  readonly #hooks: { [K in keyof XhrMethods]: OwnedHook<XhrMethods[K]> };
  #counter = 0;

  constructor(options: XhrInterceptorOptions = {}) {
    super();
    this.#now = options.now ?? (() => Date.now());
    this.#newId =
      options.newId ??
      (() => {
        this.#counter += 1;
        return `x${this.#counter}`;
      });
    this.#isInternal = options.isInternal ?? ((_url, headers) => hasInternalHeader(headers));
    this.#target = options.target ?? globalXhrTarget;
    // One hook per prototype method: a page library may wrap any subset of them, and each is released (or left) on its own.
    const hook = <K extends keyof XhrMethods>(name: K): OwnedHook<XhrMethods[K]> =>
      new OwnedHook<XhrMethods[K]>(
        () => this.#target.get()?.prototype[name],
        (fn) => {
          // only reached while the constructor exists: attach checked it, and detach writes only after reading our wrapper from it
          (this.#target.get() as XhrConstructor).prototype[name] = fn;
        },
        (value): value is XhrMethods[K] => value !== undefined,
      );
    this.#hooks = {
      open: hook('open'),
      setRequestHeader: hook('setRequestHeader'),
      send: hook('send'),
    };
    this.#captureBodies = options.captureBodies ?? true;
    this.#maxBodyBytes = options.maxBodyBytes ?? 20480;
  }

  /**
   * Apply the CURRENT launch's body policy. The interceptor is a process singleton (the first caller's constructor options would win
   * forever), so every `installNetworkCapture` re-states the policy here; an omitted field means the default (the policy of a launch
   * that passes nothing), never the previous launch's value.
   */
  setBodyPolicy(policy: { captureBodies?: boolean; maxBodyBytes?: number }): void {
    this.#captureBodies = policy.captureBodies ?? true;
    this.#maxBodyBytes = policy.maxBodyBytes ?? 20480;
  }

  /** Register a request decorator (the transformer seam); returns an unsubscribe. Observe-only until one
   *  is added — with none registered the wrapped XHR is byte-identical to the unwrapped request. */
  addRequestDecorator(decorator: RequestDecorator): () => void {
    return this.#decorators.addRequestDecorator(decorator);
  }

  protected onActivate(): void {
    const { open, setRequestHeader, send } = this.#hooks;
    if (this.#target.get() === undefined) {
      return; // no XMLHttpRequest in this runtime / target
    }
    open.attach((original) => this.#wrapOpen(original));
    setRequestHeader.attach((original) => this.#wrapSetHeader(original));
    send.attach((original) =>
      this.#wrapSend(original, setRequestHeader.original as XhrMethods['setRequestHeader']),
    );
    // Each wrapper's call of the native method is the top frame of what that method throws for the application (an invalid
    // method, a send before open): the SDK's, never the grouping location. Probed on throwaway receivers, which no listener ever
    // hears of (a receiver without an `open` of record is never captured, so nothing is emitted).
    const probe = {} as XhrInstance;
    markSdkWrapper((thrower) => this.#wrapOpen(thrower as never).call(probe, 'GET', 'about:blank'));
    markSdkWrapper((thrower) => this.#wrapSetHeader(thrower as never).call(probe, 'x', 'y'));
    markSdkWrapper((thrower) =>
      this.#wrapSend(thrower as never, thrower as never).call({} as XhrInstance),
    );
  }

  protected override onDeactivate(): void {
    // Each method is restored only while our wrapper is still the installed one (a page library may have wrapped any of them).
    this.#hooks.open.detach();
    this.#hooks.setRequestHeader.detach();
    this.#hooks.send.detach();
  }

  #wrapOpen(original: XhrMethods['open']): XhrMethods['open'] {
    const self = this;
    return function (this: XhrInstance, method: string, url: string, ...rest: unknown[]): unknown {
      // Released while a page library wrapped over us: nothing is recorded (and what an earlier open() of this object recorded is
      // dropped: the request is being re-opened), and the call goes through the one call site below (the one the activation probe
      // registered as the SDK's own frame).
      if (self.inert) {
        self.#state.delete(this);
      } else {
        self.#state.set(this, {
          method: String(method).toUpperCase(),
          url: String(url),
          headers: {},
          id: '',
          startedAt: 0,
        });
      }
      return original.apply(this, [method, url, ...rest]);
    };
  }

  #wrapSetHeader(original: XhrMethods['setRequestHeader']): XhrMethods['setRequestHeader'] {
    const self = this;
    return function (this: XhrInstance, name: string, value: string): unknown {
      const state = self.inert ? undefined : self.#state.get(this); // inert: nothing is recorded (see open)
      if (state !== undefined) {
        // Coerced, as the fetch and node:http interceptors already do. XHR was the outlier: it stored the
        // argument raw, so `setRequestHeader('X-Count', 42)` put a number into the captured headers and the
        // sanitizer threw on it, silently dropping the request half of the entry. The header sent on the
        // wire is unaffected — `original` still receives the caller's own value.
        state.headers[name] = String(value);
      }
      return original.apply(this, [name, value]);
    };
  }

  #wrapSend(
    original: XhrMethods['send'],
    originalSetHeader: XhrMethods['setRequestHeader'],
  ): XhrMethods['send'] {
    const self = this;
    return function (this: XhrInstance, body?: unknown): unknown {
      const state = self.inert ? undefined : self.#state.get(this); // inert: no id, no decorator, no listener (see open)
      if (state !== undefined && !self.#isInternal(state.url, state.headers)) {
        const id = self.#newId();
        state.id = id;
        state.startedAt = self.#now();
        // Request decorators (the transformer seam) — the ONLY place piped data is altered. Apply each
        // addition via the ORIGINAL setRequestHeader (so it lands on the real request without re-capture)
        // and mirror it into state.headers (truthful capture). With none registered, nothing is applied
        // and the request is byte-identical to the unwrapped XHR.
        const additions = self.#decorators.run({
          url: state.url,
          method: state.method,
          headers: state.headers,
        });
        if (additions !== undefined) {
          for (const [name, value] of ObjectEntries(additions)) {
            state.headers[name] = value;
            originalSetHeader.call(this, name, value);
          }
        }
        // Capture the request body (string / URLSearchParams). Reflect the runtime-implied Content-Type
        // only when the caller set none (so the captured headers match the wire and the gate keeps it).
        // Guarded (round 22): read BEFORE the real send, inside the application's call — a body the SDK cannot read is still sent.
        let reqBody: ReturnType<typeof readSyncRequestBody>;
        try {
          reqBody = readSyncRequestBody(body);
        } catch {
          reqBody = { reason: 'cant_read_data' };
        }
        if (reqBody.contentType !== undefined && !hasContentType(state.headers)) {
          state.headers['content-type'] = reqBody.contentType;
        }
        self.emit('before', {
          timestamp: state.startedAt,
          id,
          sequence: id,
          mechanism: 'xhr',
          url: state.url,
          method: state.method,
          type: 'before',
          custom: {
            headers: state.headers,
            ...(reqBody.body !== undefined ? { body: reqBody.body } : {}),
            ...(reqBody.reason !== undefined ? { no_body_reason: reqBody.reason } : {}),
          },
        });
        this.addEventListener('load', () => self.#complete(this, state));
        this.addEventListener('error', () => self.#fail(state, 'error', 'network error'));
        this.addEventListener('timeout', () => self.#fail(state, 'error', 'timeout'));
        this.addEventListener('abort', () => self.#fail(state, 'abort', 'aborted'));
      }
      return original.apply(this, [body]);
    };
  }

  // Read the RESPONSE body at `load` — already buffered, so reading is synchronous and side-effect-free
  // (no stream to disturb). Valid only for text-ish responseTypes: '' / 'text' → responseText; 'json' →
  // the parsed `response` re-serialized. Binary / document responseTypes can't be read as text →
  // cant_read_data. Bounded by maxBodyBytes (over-cap → size_too_large, body not included).
  #readResponseBody(xhr: XhrInstance): SyncBodyRead {
    const type = xhr.responseType;
    if (type === '' || type === 'text') {
      return boundedText(xhr.responseText, this.#maxBodyBytes);
    }
    if (type === 'json') {
      let json: string | undefined;
      try {
        json = JSONStringify(xhr.response);
      } catch {
        return { reason: 'cant_read_data' }; // circular / non-serializable
      }
      return json === undefined
        ? { reason: 'cant_read_data' }
        : boundedText(json, this.#maxBodyBytes);
    }
    return { reason: 'cant_read_data' }; // arraybuffer / blob / document — not text
  }

  // A listener on the application's XHR (round 22): a response it cannot read leaves the request uncaptured, never a throw (on a real
  // XHR that is a crash the SDK would report as the application's).
  #complete(xhr: XhrInstance, state: XhrState): void {
    try {
      this.#emitComplete(xhr, state);
    } catch {
      // uncaptured
    }
  }

  #emitComplete(xhr: XhrInstance, state: XhrState): void {
    const resBody = this.#captureBodies ? this.#readResponseBody(xhr) : {};
    this.emit('complete', {
      timestamp: this.#now(),
      id: state.id,
      sequence: state.id,
      mechanism: 'xhr',
      url: state.url,
      method: state.method,
      type: 'complete',
      status: xhr.status,
      statusText: xhr.statusText,
      custom: {
        headers: parseResponseHeaders(xhr.getAllResponseHeaders()),
        timings: { duration: this.#now() - state.startedAt },
        ...(resBody.body !== undefined ? { body: resBody.body } : {}),
        ...(resBody.reason !== undefined ? { no_body_reason: resBody.reason } : {}),
      },
    });
  }

  #fail(state: XhrState, stage: 'error' | 'abort', message: string): void {
    this.emit(stage, {
      timestamp: this.#now(),
      id: state.id,
      sequence: state.id,
      mechanism: 'xhr',
      url: state.url,
      method: state.method,
      type: stage,
      customError: message,
      custom: { error: message },
    });
  }
}

export function createXhrInterceptor(
  options?: XhrInterceptorOptions,
): Interceptor<Record<NetworkStage, NetworkEvent>> & RequestDecoratable {
  return new XhrInterceptor(options);
}

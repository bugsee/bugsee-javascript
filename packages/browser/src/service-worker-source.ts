import type { SystemEvent } from '@bugsee/capture';
import {
  type CaptureProvider,
  CaptureProviderBase,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption, EventName, sanitizeLocationUrl } from '@bugsee/protocol';
import { hostGlobal, hostRead } from './host-global';

// SERVICE-WORKER LIFECYCLE + `messageerror` (events.system): `sw_controller_changed`, `sw_update_found`,
// `sw_state_changed`, `message_deserialize_failed`.
//
// A service worker taking over mid-session is a classic cause of stale-asset and chunk-404 bugs, and a `postMessage` payload
// that could not be deserialized otherwise vanishes without a trace. Kept in its OWN module so only the browser launch pulls
// it in; a WebView bundle ships fixed inside a native binary.
//
// OBSERVE ONLY. This module never calls `register`, `unregister`, `update`, `postMessage` or `skipWaiting`, and never wraps
// an application object. It listens on what the page already has: `navigator.serviceWorker` (`controllerchange`,
// `messageerror`), the registrations `getRegistrations()` returns (`updatefound`), their workers (`statechange`), and `window`
// (`messageerror`). Registrations the application creates AFTER start are picked up when `ready` resolves (to the one
// registration covering the page) or the controller changes; their `installing` phase can be missed. A `MessagePort`, `BroadcastChannel` or `Worker` has no global event and
// is the application's own object: not observed.
//
// PRIVACY. Script addresses go through `sanitizeLocationUrl`. A `messageerror` event's data, source and ports are NEVER read;
// only its `origin` (sanitized).

/** At most this many service-worker events, and (separately) this many `messageerror` events, per activation. */
export const SERVICE_WORKER_EVENT_CAP = 100;
export const MESSAGE_ERROR_CAP = 50;

interface Target {
  addEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
}
export interface WorkerLike extends Target {
  readonly scriptURL?: string;
  readonly state?: string;
}
export interface RegistrationLike extends Target {
  readonly installing?: WorkerLike | null;
  readonly waiting?: WorkerLike | null;
  readonly active?: WorkerLike | null;
}
export interface ServiceWorkerContainerLike extends Target {
  readonly controller?: WorkerLike | null;
  readonly ready?: PromiseLike<RegistrationLike>;
  getRegistrations?(): PromiseLike<readonly RegistrationLike[]>;
}

export interface ServiceWorkerSourceEnv {
  /** The window (`messageerror`, and where `navigator.serviceWorker` is read); default the host `window`. */
  window?: (Target & { readonly navigator?: { readonly serviceWorker?: unknown } }) | undefined;
  /** Overrides `window.navigator.serviceWorker`. Absent (insecure context, old engine): only `window` is observed. */
  container?: ServiceWorkerContainerLike | undefined;
  onError?: (error: unknown) => void;
}

// `installing` is not observable as a change (the worker is already installing when `updatefound` fires): `sw_update_found` carries it.
const STATES = new Set(['installed', 'activating', 'activated', 'redundant']);

/** The reporter wrapped so a throwing reporter can never escape into the browser's event dispatch. */
function guarded(
  onError: ((error: unknown) => void) | undefined,
): ((error: unknown) => void) | undefined {
  if (onError === undefined) return undefined;
  return (error) => {
    try {
      onError(error);
    } catch {
      /* the reporter itself failed */
    }
  };
}

/** The sanitized address with its query and fragment removed: a worker script's version token is not worth shipping. */
const withoutQuery = (raw: string): string =>
  sanitizeLocationUrl(raw)
    .replace(/[?#].*$/s, '')
    .replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/]*@/, '$1');

class ServiceWorkerSource extends InterceptorBase<{ event: SystemEvent }> {
  readonly name = 'browser-service-worker';
  readonly #win: ServiceWorkerSourceEnv['window'];
  readonly #container: ServiceWorkerContainerLike | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  #off: Array<() => void> = [];
  #seen = new WeakSet<object>();
  #generation = 0;
  #sent = 0;
  #sentMessageErrors = 0;
  #previousController: string | undefined;

  constructor(
    win: ServiceWorkerSourceEnv['window'],
    container: ServiceWorkerContainerLike | undefined,
    onError: ((error: unknown) => void) | undefined,
  ) {
    const report = guarded(onError);
    super(report);
    this.#win = win;
    this.#container = container;
    this.#onError = report;
  }

  #url(worker: WorkerLike | null | undefined): string | undefined {
    if (worker === null || worker === undefined) return undefined;
    const raw = hostRead(() => worker.scriptURL, this.#onError);
    return typeof raw === 'string' && raw !== '' ? withoutQuery(raw) : undefined;
  }

  #emitSw(name: EventName, params: Record<string, unknown>): void {
    if (this.#sent >= SERVICE_WORKER_EVENT_CAP) return;
    this.#sent++;
    this.emit('event', { name, params });
  }

  #listen(target: Target, type: string, listener: (event: Event) => void, capture = false): void {
    try {
      target.addEventListener(type, listener, capture);
      this.#off.push(() => {
        try {
          target.removeEventListener(type, listener, capture);
        } catch (error) {
          this.#onError?.(error); // one hostile target must not keep the others attached
        }
      });
    } catch (error) {
      // A hostile target costs only this listener: never an exception into the page's event dispatch or into start().
      this.#onError?.(error);
    }
  }

  protected onActivate(): void {
    this.#sent = 0;
    this.#sentMessageErrors = 0;
    this.#seen = new WeakSet();
    const generation = ++this.#generation;
    const win = this.#win;
    const container = this.#container;
    if (win !== undefined) {
      this.#listen(win, 'messageerror', (e) => this.#onMessageError(e, 'window'), true);
    }
    if (container === undefined) return;
    this.#listen(container, 'messageerror', (e) => this.#onMessageError(e, 'service_worker'));
    this.#previousController = this.#url(hostRead(() => container.controller, this.#onError));
    this.#listen(container, 'controllerchange', () => {
      const current = this.#url(hostRead(() => container.controller, this.#onError));
      const previous = this.#previousController;
      this.#previousController = current;
      this.#emitSw(EventName.SW_CONTROLLER_CHANGED, {
        ...(current !== undefined ? { scriptURL: current } : {}),
        ...(previous !== undefined ? { previousScriptURL: previous } : {}),
      });
      this.#scan(container, generation);
    });
    this.#scan(container, generation);
    const ready = hostRead(() => container.ready, this.#onError);
    if (ready !== undefined) {
      this.#later(ready, (registration) => this.#attachRegistration(registration), generation);
    }
  }

  /** Runs `use` on a promise's value while this activation is still current; a rejection or throw is reported, never thrown. */
  #later<T>(promise: PromiseLike<T>, use: (value: T) => void, generation: number): void {
    try {
      promise.then(
        (value) => {
          if (generation !== this.#generation) return;
          try {
            use(value);
          } catch (error) {
            this.#onError?.(error);
          }
        },
        (error) => this.#onError?.(error),
      );
    } catch (error) {
      this.#onError?.(error); // a non-thenable or a throwing `then`
    }
  }

  #scan(container: ServiceWorkerContainerLike, generation: number): void {
    const list = hostRead(() => container.getRegistrations?.(), this.#onError);
    if (list === undefined) return;
    this.#later(
      list,
      (registrations) => {
        for (const registration of registrations) this.#attachRegistration(registration);
      },
      generation,
    );
  }

  #attachRegistration(registration: RegistrationLike): void {
    // A hostile host could hand back a primitive; a WeakSet would throw on it and stop the loop over the rest.
    if (typeof registration !== 'object' || registration === null) return;
    if (this.#seen.has(registration)) return;
    this.#seen.add(registration);
    this.#listen(registration, 'updatefound', () => {
      const worker = hostRead(() => registration.installing, this.#onError);
      const scriptURL = this.#url(worker);
      this.#emitSw(EventName.SW_UPDATE_FOUND, scriptURL !== undefined ? { scriptURL } : {});
      if (worker !== null && worker !== undefined) this.#attachWorker(worker);
    });
    for (const slot of ['installing', 'waiting', 'active'] as const) {
      const worker = hostRead(() => registration[slot], this.#onError);
      if (worker !== null && worker !== undefined) this.#attachWorker(worker);
    }
  }

  #attachWorker(worker: WorkerLike): void {
    // A hostile host could hand back a primitive; a WeakSet would throw on it.
    if (typeof worker !== 'object' || worker === null) return;
    if (this.#seen.has(worker)) return;
    this.#seen.add(worker);
    this.#listen(worker, 'statechange', () => {
      const state = hostRead(() => worker.state, this.#onError);
      if (typeof state !== 'string' || !STATES.has(state)) return;
      const scriptURL = this.#url(worker);
      this.#emitSw(EventName.SW_STATE_CHANGED, {
        state,
        ...(scriptURL !== undefined ? { scriptURL } : {}),
      });
    });
  }

  #onMessageError(event: Event, target: 'window' | 'service_worker'): void {
    if (this.#sentMessageErrors >= MESSAGE_ERROR_CAP) return;
    // A page script can dispatch its own event; only the browser's own are deserialization failures.
    if (hostRead(() => event.isTrusted, this.#onError) === false) return;
    this.#sentMessageErrors++;
    // `data`, `source` and `ports` are deliberately never read.
    const raw = hostRead(() => (event as { origin?: unknown }).origin, this.#onError);
    // An empty or opaque (`null`) origin says nothing.
    const origin =
      typeof raw === 'string' && raw !== '' && raw !== 'null' ? withoutQuery(raw) : undefined;
    this.emit('event', {
      name: EventName.MESSAGE_DESERIALIZE_FAILED,
      params: { target, ...(origin !== undefined ? { origin } : {}) },
    });
  }

  protected override onDeactivate(): void {
    this.#generation++;
    const off = this.#off;
    this.#off = [];
    for (const f of off) f();
  }
}

export function createServiceWorkerSource(
  env: ServiceWorkerSourceEnv = {},
): Interceptor<{ event: SystemEvent }> {
  const win =
    'window' in env
      ? env.window
      : hostGlobal<NonNullable<typeof env.window>>('window', env.onError);
  const container =
    'container' in env
      ? env.container
      : (hostRead(() => win?.navigator?.serviceWorker, env.onError) as
          | ServiceWorkerContainerLike
          | undefined);
  return new ServiceWorkerSource(win, container, env.onError);
}

/**
 * Routes the source's events into `events.system`, gated by `captureSystemEvents` like the lifecycle provider. A provider of
 * its own (under its own name) rather than a merge into the lifecycle source, so this surface stays out of that
 * source's wiring.
 */
class ServiceWorkerProvider extends CaptureProviderBase {
  readonly name = 'events.system.service-worker';
  readonly controllingOption = BugseeOption.CaptureSystemEvents;
  readonly #source: Interceptor<{ event: SystemEvent }>;
  readonly #now: () => number;
  #off: (() => void) | null = null;

  constructor(source: Interceptor<{ event: SystemEvent }>, now: () => number) {
    super();
    this.#source = source;
    this.#now = now;
  }

  protected onStart(): void {
    this.#off = this.#source.on('event', (event) => {
      const timestamp = this.#now();
      this.capture('events.system', timestamp, {
        timestamp,
        name: event.name,
        ...(event.params !== undefined ? { params: event.params } : {}),
      });
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
  }
}

export function createServiceWorkerProvider(
  source: Interceptor<{ event: SystemEvent }>,
  now: () => number = () => Date.now(),
): CaptureProvider {
  return new ServiceWorkerProvider(source, now);
}

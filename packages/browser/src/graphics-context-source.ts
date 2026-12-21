import type { SystemEvent, SystemEventSource } from '@bugsee/capture';
import { type Interceptor, InterceptorBase } from '@bugsee/core';
import { EventName } from '@bugsee/protocol';
import { hostGlobal, hostRead } from './host-global';
import { isMaskedTarget, targetLabel } from './interaction-source';

// `graphics_context_lost` / `graphics_context_restored` (events.system): the "canvas went black" class of bug (GPU process
// reset, driver crash, memory pressure, too many contexts), which the browser announces through events the page owns.
// Kept in its OWN module so only the browser launch pulls it in; a WebView bundle ships fixed inside a native binary.
//
// The events do not bubble, but a CAPTURE listener on the window sees them for every canvas in the document. NOT covered:
// an OffscreenCanvas, a canvas outside the document, a canvas inside a shadow root (these events are
// not composed, so their path stops at the root) and a canvas in an iframe (its events go to the iframe's own window): the
// event never reaches this window.
// WebGPU is deliberately NOT observed: `GPUDevice.lost` is a promise on a device the page creates, there is no global
// event, and the only way to see it is to wrap `requestAdapter` / `requestDevice`, an invasive patch of a graphics entry
// point that the application owns. No canvas content is ever read: only the event, and the canvas's PII-safe label
// (`targetLabel`, absent for a masked / blocked / indescribable canvas).

/** At most this many `lost` (and, separately, this many `restored`) events per activation, so a storm cannot flood `events.system`. */
export const GRAPHICS_EVENT_CAP = 50;
const MAX_STATUS_MESSAGE = 128;
/** The canvas label is the page's own id and classes: bounded like the status message. */
const MAX_TARGET = 128;

/** The add/remove-listener surface (a window). */
export interface GraphicsEventTarget {
  addEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
}

export interface GraphicsContextEnv {
  /** The window to listen on; default the host `window`. Absent: the source does nothing. */
  window?: GraphicsEventTarget;
  onError?: (error: unknown) => void;
}

type Api = 'webgl' | '2d';
const SIGNALS: ReadonlyArray<readonly [string, Api, boolean]> = [
  ['webglcontextlost', 'webgl', true],
  ['webglcontextrestored', 'webgl', false],
  ['contextlost', '2d', true],
  ['contextrestored', '2d', false],
];

/** The reporter wrapped so that a throwing reporter can never escape into the browser's event dispatch. */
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

class GraphicsContextSource extends InterceptorBase<{ event: SystemEvent }> {
  readonly name = 'browser-graphics-context';
  readonly #win: GraphicsEventTarget | undefined;
  #off: Array<() => void> = [];
  // Separate budgets: a flapping GPU that exhausts the losses must still be able to report that it recovered.
  #sentLost = 0;
  #sentRestored = 0;

  readonly #onError: ((error: unknown) => void) | undefined;

  constructor(win: GraphicsEventTarget | undefined, onError?: (error: unknown) => void) {
    const report = guarded(onError);
    super(report);
    this.#win = win;
    this.#onError = report;
  }

  protected onActivate(): void {
    const win = this.#win;
    if (win === undefined) return;
    this.#sentLost = 0;
    this.#sentRestored = 0;
    try {
      for (const [type, api, lost] of SIGNALS) {
        const listener = (event: Event): void => this.#handle(event, api, lost);
        win.addEventListener(type, listener, true);
        this.#off.push(() => win.removeEventListener(type, listener, true));
      }
    } catch (error) {
      // Without an error seam `on()` throws (with one the base reports it and rolls back too), so the caller never receives an unsubscribe handle: unwind what was attached before rethrowing.
      this.onDeactivate();
      throw error;
    }
  }

  #handle(event: Event, api: Api, lost: boolean): void {
    if (lost) {
      if (this.#sentLost >= GRAPHICS_EVENT_CAP) return;
      this.#sentLost++;
    } else {
      if (this.#sentRestored >= GRAPHICS_EVENT_CAP) return;
      this.#sentRestored++;
    }
    const node = hostRead(() => event.target, this.#onError);
    const label = isMaskedTarget(node) ? undefined : targetLabel(node);
    const target = label?.slice(0, MAX_TARGET);
    const message =
      api === 'webgl'
        ? hostRead(() => (event as { statusMessage?: unknown }).statusMessage, this.#onError)
        : undefined;
    const statusMessage =
      typeof message === 'string' && message !== ''
        ? message.slice(0, MAX_STATUS_MESSAGE)
        : undefined;
    this.emit('event', {
      name: lost ? EventName.GRAPHICS_CONTEXT_LOST : EventName.GRAPHICS_CONTEXT_RESTORED,
      params: {
        api,
        ...(statusMessage !== undefined ? { statusMessage } : {}),
        ...(target !== undefined ? { target } : {}),
      },
    });
  }

  protected override onDeactivate(): void {
    const off = this.#off;
    this.#off = [];
    for (const f of off) f();
  }
}

export function createGraphicsContextSource(
  env: GraphicsContextEnv = {},
): Interceptor<{ event: SystemEvent }> {
  const win = env.window ?? hostGlobal<GraphicsEventTarget>('window', env.onError);
  return new GraphicsContextSource(win, env.onError);
}

class MergedSystemEvents extends InterceptorBase<{ event: SystemEvent }> {
  readonly name = 'browser-system-events-merged';
  readonly #sources: readonly SystemEventSource[];
  #off: Array<() => void> = [];

  constructor(sources: readonly SystemEventSource[], onError?: (error: unknown) => void) {
    // A throw from the downstream listener (the events provider) must still be reported, as the source's own emitter did.
    super(guarded(onError));
    this.#sources = sources;
  }

  protected onActivate(): void {
    // Pushed one by one so a later failure can unwind the earlier handles.
    try {
      for (const source of this.#sources)
        this.#off.push(source.on('event', (e) => this.emit('event', e)));
    } catch (error) {
      // Without an error seam `on()` throws (with one the base reports it and rolls back too), so the caller never receives an unsubscribe handle: unwind before rethrowing.
      this.onDeactivate();
      throw error;
    }
  }

  protected override onDeactivate(): void {
    const off = this.#off;
    this.#off = [];
    for (const f of off) f();
  }
}

/**
 * ONE `events.system` source out of the launch's system-events source and the graphics one (a client takes one provider per
 * name). Subscribing to it subscribes to both (activating them); dropping the last listener drops both.
 */
export function mergeSystemEventSources(
  primary: SystemEventSource,
  extra: SystemEventSource,
  onError?: (error: unknown) => void,
): SystemEventSource {
  return new MergedSystemEvents([primary, extra], onError);
}

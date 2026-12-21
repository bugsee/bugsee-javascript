import {
  type BlackoutGate,
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  getOrCreateInterceptor,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { reportGuarded } from '@bugsee/util';
import { hostRead } from './host-global';
import { describeTarget } from './input-source';

// Browser UI-STATE SOURCE: the modes a layout or behavior bug can depend on that no other source records, as BREADCRUMBS
// (no new wire name: the viewer needs the moment, not a state curve).
//
//  - `beforeprint` / `afterprint` (on the window)      -> `ui.print`   { phase: 'before' | 'after' }
//  - `enterpictureinpicture` / `leavepictureinpicture` -> `ui.pip`     { state: 'enter' | 'leave', view.* }
//    (document, capture phase: the event fires on the <video>, so a document-level capture listener sees it first)
//  - `screen` `change` + `screen.isExtended` (Chromium) -> `display.extended` { isExtended } (only on a change of the value)
//
//  - `fullscreenchange` (document, capture)           -> `ui.fullscreen` { state: 'enter' | 'exit', view.* }
//    (the Fullscreen API is independent of the manifest display mode behind `display_mode_changed`, so an element going
//    fullscreen is recorded here with the element; the state is read from the injected document, never guessed)
//
// LIMITS: only the unprefixed `fullscreenchange` is observed (Safari before 16.4 fires `webkitfullscreenchange`; iPhone
// Safari has no element fullscreen, only `webkitbeginfullscreen` on a <video>), and Firefox has no picture-in-picture events,
// so `ui.pip` is Chromium/Safari only. Chromium's Document Picture-in-Picture (`window.documentPictureInPicture`) fires its
// own events and is not observed.
//
// WAKE LOCK IS DELIBERATELY NOT OBSERVED: a sentinel is only reachable by wrapping
// `navigator.wakeLock.request`, which patches an app-visible API and sits in the app's call path (and the SDK must never
// request a lock itself); there is no non-invasive way to see the app's sentinels.
//
// PRIVACY: the <video> is described by `describeTarget` (id/class/tag; a masked element drops the breadcrumb entirely), never
// by its text, `src` or title. The print breadcrumbs carry nothing but the phase. Only trusted events count (a page script
// can dispatch its own). Each listener self-skips where its target is absent.

interface Listenable {
  addEventListener(type: string, listener: (event: Event) => void, options?: boolean): void;
  removeEventListener(type: string, listener: (event: Event) => void, options?: boolean): void;
}

export interface UiStateEnv {
  /** Where `beforeprint` / `afterprint` fire (the window). */
  window?: Listenable;
  /** Where the capture-phase picture-in-picture and fullscreen events are observed (the document). */
  document?: Listenable;
  /** The `screen` object (`change` event + `isExtended`). */
  screen?: Listenable & { isExtended?: unknown };
  maskSelector?: string;
}

export type UiStateSource = EventSubscribable<{ breadcrumb: BreadcrumbInput }>;

const trusted = (event: Event): boolean => (event as { isTrusted?: unknown }).isTrusted !== false;

class UiStateSourceImpl extends InterceptorBase<{ breadcrumb: BreadcrumbInput }> {
  readonly name = 'browser-ui-state';
  readonly #env: UiStateEnv;
  readonly #mask: string;
  #extended: boolean | undefined;

  constructor(env: UiStateEnv) {
    super();
    this.#env = env;
    this.#mask = env.maskSelector ?? '[data-bugsee-hidden]';
  }

  /** Observe-only: nothing a hostile event or target does may reach the app's dispatch. */
  #guard(handler: (event: Event) => void): (event: Event) => void {
    return (event) => {
      try {
        if (trusted(event)) handler(event);
      } catch {
        // observe-only
      }
    };
  }

  #print(phase: 'before' | 'after'): (event: Event) => void {
    return this.#guard(() =>
      this.emit('breadcrumb', {
        type: 'user',
        category: 'ui.print',
        level: 'info',
        message: phase === 'before' ? 'Print dialog opened' : 'Print dialog closed',
        data: { phase },
      }),
    );
  }

  /** One element-bearing crumb: the target through `describeTarget`; a masked element drops the crumb entirely. */
  #elementCrumb(event: Event, category: string, state: string, message: string): void {
    const desc = describeTarget(event.target, this.#mask);
    if (desc.masked === true) return; // a masked element's participation is withheld
    const data: Record<string, unknown> = { state };
    if (desc.id !== undefined) data['view.id'] = desc.id;
    if (desc.class !== undefined) data['view.class'] = desc.class;
    if (desc.tag !== undefined) data['view.tag'] = desc.tag;
    this.emit('breadcrumb', { type: 'user', category, level: 'info', message, data });
  }

  #pip(state: 'enter' | 'leave'): (event: Event) => void {
    return this.#guard((event) =>
      this.#elementCrumb(
        event,
        'ui.pip',
        state,
        state === 'enter' ? 'Entered picture-in-picture' : 'Left picture-in-picture',
      ),
    );
  }

  readonly #onFullscreen = this.#guard((event) => {
    // `fullscreenElement` on the event's own document: set while in fullscreen, null after leaving
    const doc = this.#env.document as { fullscreenElement?: unknown } | undefined;
    // the event targets the element that changed; with a NESTED stack (A, then B inside it) leaving B leaves A as
    // `fullscreenElement`, so only the target being the current element means "entered"
    const entered = doc?.fullscreenElement != null && doc.fullscreenElement === event.target;
    this.#elementCrumb(
      event,
      'ui.fullscreen',
      entered ? 'enter' : 'exit',
      entered ? 'Entered fullscreen' : 'Left fullscreen',
    );
  });

  #readExtended(): boolean | undefined {
    const value = hostRead(() => this.#env.screen?.isExtended);
    return typeof value === 'boolean' ? value : undefined;
  }

  readonly #onBeforePrint = this.#print('before');
  readonly #onAfterPrint = this.#print('after');
  readonly #onEnterPip = this.#pip('enter');
  readonly #onLeavePip = this.#pip('leave');
  readonly #onScreen = this.#guard(() => {
    const now = this.#readExtended();
    if (now === undefined || now === this.#extended) return;
    this.#extended = now;
    this.emit('breadcrumb', {
      type: 'system',
      category: 'display.extended',
      level: 'info',
      message: now ? 'Multiple displays in use' : 'Single display in use',
      data: { isExtended: now },
    });
  });

  protected onActivate(): void {
    const { window: win, document: doc, screen } = this.#env;
    win?.addEventListener('beforeprint', this.#onBeforePrint);
    win?.addEventListener('afterprint', this.#onAfterPrint);
    doc?.addEventListener('enterpictureinpicture', this.#onEnterPip, true);
    doc?.addEventListener('leavepictureinpicture', this.#onLeavePip, true);
    doc?.addEventListener('fullscreenchange', this.#onFullscreen, true);
    this.#extended = this.#readExtended(); // the baseline is silent: only a change is a breadcrumb
    if (this.#extended !== undefined) screen?.addEventListener('change', this.#onScreen);
  }

  protected override onDeactivate(): void {
    const { window: win, document: doc, screen } = this.#env;
    win?.removeEventListener('beforeprint', this.#onBeforePrint);
    win?.removeEventListener('afterprint', this.#onAfterPrint);
    doc?.removeEventListener('enterpictureinpicture', this.#onEnterPip, true);
    doc?.removeEventListener('leavepictureinpicture', this.#onLeavePip, true);
    doc?.removeEventListener('fullscreenchange', this.#onFullscreen, true);
    screen?.removeEventListener('change', this.#onScreen);
  }
}

export function createUiStateSource(
  env: UiStateEnv = {},
): Interceptor<{ breadcrumb: BreadcrumbInput }> {
  return new UiStateSourceImpl(env);
}

const listenable = (value: unknown): value is Listenable =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Listenable).addEventListener === 'function' &&
  typeof (value as Listenable).removeEventListener === 'function';

/** The window's UI-state source, shared through the carrier; each surface the window lacks is simply not listened to. */
export function uiStateSourceFor(
  win: object | undefined,
  doc: object | undefined,
  carrier?: object,
  onError?: (error: unknown) => void,
): (Interceptor<{ breadcrumb: BreadcrumbInput }> & UiStateSource) | undefined {
  try {
    const screen = hostRead(() => (win as { screen?: unknown } | undefined)?.screen, onError);
    const env: UiStateEnv = {
      ...(listenable(win) ? { window: win } : {}),
      ...(listenable(doc) ? { document: doc } : {}),
      ...(listenable(screen) ? { screen } : {}),
    };
    if (env.window === undefined && env.document === undefined && env.screen === undefined) {
      return undefined;
    }
    return getOrCreateInterceptor('browser-ui-state', () => createUiStateSource(env), carrier);
  } catch (error) {
    reportGuarded(onError, error); // a blocked or hostile window costs this surface only
    return undefined;
  }
}

/**
 * Pumps the source into `client.addBreadcrumb`, in two kinds because a provider names ONE controlling option:
 *  - `state` (`ui.print`, `display.extended`): gated by `captureBreadcrumbs` (the client sink).
 *  - `interaction` (`ui.pip`, `ui.fullscreen`): user-initiated and carrying element identity, so ALSO gated by
 *    `captureInteractions`, like `ui.dialog` / `ui.popover` (`captureInteractions:false` = nothing about how the user interacts).
 */
export type UiStateKind = 'state' | 'interaction';
const INTERACTION_CATEGORIES = new Set(['ui.pip', 'ui.fullscreen']);
class UiStateProvider extends CaptureProviderBase {
  readonly name: string;
  readonly controllingOption: string;
  readonly #kind: UiStateKind;
  readonly #source: UiStateSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #blackout: BlackoutGate | undefined;
  #off: (() => void) | null = null;

  constructor(
    source: UiStateSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    blackout: BlackoutGate | undefined,
    kind: UiStateKind,
  ) {
    super();
    this.#kind = kind;
    this.name = kind === 'state' ? 'ui-state' : 'ui-state-interactions';
    this.controllingOption =
      kind === 'state' ? BugseeOption.CaptureBreadcrumbs : BugseeOption.CaptureInteractions;
    this.#source = source;
    this.#sink = sink;
    this.#blackout = blackout;
  }

  protected onStart(): void {
    this.#off = this.#source.on('breadcrumb', (crumb) => {
      // each provider forwards only its own kind; blackout (visual capture, like the `ui.*` crumbs) drops both
      if (INTERACTION_CATEGORIES.has(crumb.category ?? '') !== (this.#kind === 'interaction'))
        return;
      if (this.#blackout?.isActive() !== true) this.#sink(crumb);
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
  }
}

export function createUiStateProvider(
  source: UiStateSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  blackout: BlackoutGate | undefined,
  kind: UiStateKind,
): CaptureProvider {
  return new UiStateProvider(source, sink, blackout, kind);
}

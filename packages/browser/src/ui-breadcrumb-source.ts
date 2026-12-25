import {
  type BlackoutGate,
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { MathMin, NumberIsFinite, ObjectAssign, ObjectKeys } from '@bugsee/util';
import { hostGlobal, hostRead } from './host-global';
import { describeTarget } from './input-source';
import { type SensitiveLatchWatchEnv, watchSensitiveTypeFlips } from './sensitive-latch-watch';

// Browser UI-BREADCRUMB SOURCE — the DOM analog of Android's gesture-to-breadcrumb producer
// (`capture/providers/breadcrumbs/BreadcrumbInputGesture.java`).
//
// WHY THIS FILE EXISTS (the split, product-owner settled). `change` / `submit` / `focus` are NOT input
// events: they are STATE-CHANGE events. `InputEvent.type` on the `input` stream is Android's
// `InputEventStage` (`interception/input/InputEventStage.java` — exactly
// unknown|begin|move|end|scroll|keydown|keyup), an enum produced by SDKs that have no DOM and which
// those three values structurally cannot join. They used to ride `input.json` under `tool: Other`,
// where every consumer discarded them: both native WebView receivers drop them, and the viewer's
// `processInput` renders tools 1/2/3 only. They belong in the breadcrumb trail instead.
//
// Android already draws this exact line: `BugseeInputInterceptionCoordinator` has TWO dispatchers —
// `getInputDispatcher()` (raw `InputEvent`s → the input capture provider → `input.json`) and
// `getGestureDispatcher()` (recognised `GestureEvent`s → the breadcrumb + frustration providers). This
// source is the JS `getGestureDispatcher()` leg; `input-source.ts` is the `getInputDispatcher()` leg.
//
// THE SHAPE is `BreadcrumbInputGesture.emitBreadcrumb` (`:62-89`) verbatim:
//   { type:'user', category:'ui.<signal>', level:'info', data:{'view.id','view.class','view.tag'},
//     timestamp: <the moment of the DOM event, not of breadcrumb creation> }
// `type: 'user'` means a user-ORIGINATED breadcrumb — Android's own literal `entry.type = "user"`. It is
// NOT the `*.user` STREAM and does not violate the binding "SDK code must not write into `user.*`" rule:
// these entries go to the `breadcrumbs` file, and `events.user`/`traces.user` remain reserved for
// `client.event()`/`client.trace()`. Do not "fix" this to something else.
//
// Android also stamps `displayId` and (for scrolls) `direction`; a browser has neither, so `data` holds
// the three `view.*` keys (each omitted when the descriptor does not carry it — exactly the
// null-checked `setData` calls Android makes) plus, for the signals that have one, `validity` (ui.invalid:
// the true ValidityState flag names), `action` (ui.dialog: close|cancel) or `state` (ui.popover: open|closed).
//
// PII discipline: the target descriptor is `describeTarget` (`input-source.ts`) — the ONE PII-safe
// descriptor, which collapses anything the SHARED `isSensitiveInput` definition matches, or anything
// under the app's mask selector, to `{ tag, masked: true }`. See THE SECURE-FIELD EXCLUSION below for
// why a masked target drops the breadcrumb entirely rather than reporting the collapsed descriptor.
// Listeners are capture-phase + passive and never preventDefault/stopPropagation; no element value, and
// no editable text, is ever read.

/** The add/remove-listener surface the source attaches to (a document, in practice). */
interface UiEventTarget {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: EventListenerOptions | boolean,
  ): void;
}

/** Injected configuration (each field defaults to the real global). */
export interface UiBreadcrumbEnv {
  /** Where to attach the capture-phase listeners. Default the global `document`. */
  target?: UiEventTarget;
  /** Elements (or subtrees) the app marked hidden. Default `[data-bugsee-hidden]`. */
  maskSelector?: string;
  /**
   * Which optional DOM features exist. Each default is detected off the host global (`HTMLDialogElement`
   * / `HTMLElement.prototype.popover`); the listeners for an absent feature are never attached.
   */
  supports?: { dialog?: boolean; popover?: boolean };
  /** Wall-clock reading; default `Date.now`. */
  now?: () => number;
  /** The `Event.timeStamp` epoch anchor; default `performance.timeOrigin` (absent → `now()` is used). */
  timeOrigin?: number;
  /** Where the show-password latch watches for `type` flips (default: the host document). Test seam. */
  sensitiveWatch?: SensitiveLatchWatchEnv;
}

/** A source of UI breadcrumbs — a listenable `breadcrumb` emitter. */
export type UiBreadcrumbSource = EventSubscribable<{ breadcrumb: BreadcrumbInput }>;

/**
 * The DOM signals this source observes → the breadcrumb category each becomes.
 *
 * `focusin`, not `focus`: `focus` does not bubble, so a document-level listener would never see it.
 * The CATEGORY stays `ui.focus` — the trail names the interaction, not the DOM event that carried it.
 */
const SIGNALS = {
  change: 'ui.change',
  submit: 'ui.submit',
  focusin: 'ui.focus',
  invalid: 'ui.invalid',
} as const;

// Feature-gated signals (self-skipped where the platform lacks them). `invalid`, `close`, `cancel` and
// `toggle` do not bubble, which is why every listener here is capture-phase.
//  - `close`/`cancel` also fire on non-dialogs (`cancel` on `<input type=file>`), so the handler filters
//    on the target being a `<dialog>`.
//  - `toggle` also fires on `<details>`, so the handler filters on the `popover` attribute. We observe
//    the settled `toggle`, not the cancelable `beforetoggle`, so one transition yields one breadcrumb.
const DIALOG_SIGNALS = { close: 'ui.dialog', cancel: 'ui.dialog' } as const;
const POPOVER_SIGNALS = { toggle: 'ui.popover' } as const;
type DomSignal = keyof typeof SIGNALS | keyof typeof DIALOG_SIGNALS | keyof typeof POPOVER_SIGNALS;

const INVALID_DEDUPE_MS = 1_000;

// The `ValidityState` flags (never `validationMessage`, which an app can set to echo the input, and
// never the value). `valid` is the absence of every other flag, so it is not listed.
const VALIDITY_FLAGS = [
  'valueMissing',
  'typeMismatch',
  'patternMismatch',
  'tooLong',
  'tooShort',
  'rangeUnderflow',
  'rangeOverflow',
  'stepMismatch',
  'badInput',
  'customError',
] as const;

// Capture phase so we observe before the app's bubbling handlers; passive so the browser knows we never
// preventDefault. We never call stopPropagation/preventDefault — the event reaches the app untouched.
const ADD_OPTIONS: AddEventListenerOptions = { capture: true, passive: true };
const REMOVE_OPTIONS: EventListenerOptions = { capture: true };

class UiBreadcrumbSourceImpl extends InterceptorBase<{ breadcrumb: BreadcrumbInput }> {
  readonly name = 'browser-ui-breadcrumbs';
  readonly #target: UiEventTarget | undefined;
  readonly #mask: string;
  readonly #now: () => number;
  readonly #timeOrigin: number | undefined;
  readonly #sensitiveWatch: SensitiveLatchWatchEnv | undefined;
  #unwatch: (() => void) | undefined;

  // Each handler is wrapped by #dispatch: the breadcrumb is built inside a try/catch, so a malformed
  // event, an instrumented DOM target, or an invalid app-supplied maskSelector (Element.closest throws)
  // can NEVER propagate out of the capture-phase listener into the app's own dispatch. A build throw
  // drops the whole breadcrumb — fail-safe, never a partial/unmasked leak.
  readonly #handlers: Partial<Record<DomSignal, (event: Event) => void>> = {};

  // `invalid` also fires when the APP calls `checkValidity()`/`reportValidity()` (e.g. validate-as-you-type),
  // which would flood the bounded breadcrumb buffer with one crumb per field per keystroke; the same
  // element is therefore reported at most once per INVALID_DEDUPE_MS.
  readonly #lastInvalid = new WeakMap<object, number>();

  #invalidNotRepeated(node: unknown): boolean {
    if (typeof node !== 'object' || node === null) return true;
    const now = this.#now();
    const last = this.#lastInvalid.get(node);
    if (last !== undefined && now - last < INVALID_DEDUPE_MS) return false;
    this.#lastInvalid.set(node, now);
    return true;
  }

  constructor(
    target: UiEventTarget | undefined,
    mask: string,
    now: () => number,
    origin?: number,
    supports: { dialog?: boolean; popover?: boolean } = {},
    sensitiveWatch?: SensitiveLatchWatchEnv,
  ) {
    super();
    this.#sensitiveWatch = sensitiveWatch;
    this.#target = target;
    this.#mask = mask;
    this.#now = now;
    this.#timeOrigin = origin;
    const handlers = this.#handlers;
    handlers.change = this.#dispatch(SIGNALS.change);
    handlers.submit = this.#dispatch(SIGNALS.submit);
    handlers.focusin = this.#dispatch(SIGNALS.focusin);
    handlers.invalid = this.#dispatch(
      SIGNALS.invalid,
      (e) => {
        const validity = (e.target as { validity?: Record<string, unknown> } | null)?.validity;
        const failed = VALIDITY_FLAGS.filter((flag) => validity?.[flag] === true);
        return failed.length > 0 ? { validity: failed } : {};
      },
      (e) => this.#invalidNotRepeated(e.target),
    );
    if (supports.dialog === true) {
      for (const type of ObjectKeys(DIALOG_SIGNALS) as (keyof typeof DIALOG_SIGNALS)[]) {
        handlers[type] = this.#dispatch(
          DIALOG_SIGNALS[type],
          () => ({ action: type }),
          (e) => tagOf(e.target) === 'dialog',
        );
      }
    }
    if (supports.popover === true) {
      handlers.toggle = this.#dispatch(
        POPOVER_SIGNALS.toggle,
        (e) => {
          const state = (e as { newState?: unknown }).newState;
          return state === 'open' || state === 'closed' ? { state } : {};
        },
        (e) => hasPopoverAttribute(e.target),
      );
    }
  }

  /**
   * The moment the interaction happened, mirroring Android's `entry.timestamp = event.timestamp`
   * ("stamped when the interceptor recognised the gesture, not at breadcrumb time").
   *
   * `Event.timeStamp` is a `DOMHighResTimeStamp` measured from `performance.timeOrigin`, so wall clock
   * is `timeOrigin + timeStamp`. Both operands of that sum are host-provided (`timeOrigin` reaches here
   * through an unchecked `globalThis` cast — see `createUiBreadcrumbSource`; `timeStamp` through the
   * `Event` object) and are guarded IDENTICALLY: `Number.isFinite` is false for any non-number, so it
   * screens `undefined`/`NaN`/strings in one test on EACH side — a non-compliant host that hands either
   * one a `NaN` (or a string) must not silently poison the sum into `NaN`. `timeOrigin === 0` is treated
   * as no-origin too, though it passes `Number.isFinite`: no spec-compliant host anchors a real page's
   * clock at the Unix epoch itself, so accepting a literal 0 would just be `NaN`'s twin failure mode —
   * silently stamping breadcrumbs ~1970 and corrupting the trail order — for zero practical upside,
   * since no genuine caller has a reason to report exactly 0. When either guard trips, fall back to the
   * clock; and the result is separately clamped to `now()` so a pre-`DOMHighResTimeStamp` browser's
   * epoch-valued `timeStamp` (old Firefox/IE reported one) cannot stamp a breadcrumb decades in the
   * future and sort the whole trail wrong. The event has already happened, so it can never legitimately
   * be in the future.
   */
  #eventTime(event: Event): number {
    const now = this.#now();
    const origin = this.#timeOrigin;
    const stamp = (event as { timeStamp?: unknown }).timeStamp;
    // `origin === undefined` is redundant with `!Number.isFinite(origin)` at runtime (both are false for
    // `undefined`) but is what lets TS narrow `origin` to `number` below — `Number.isFinite` isn't a type
    // predicate, so without this disjunct the compiler can't see that a non-`undefined` origin survives.
    if (origin === undefined || !NumberIsFinite(origin) || origin === 0 || !NumberIsFinite(stamp)) {
      return now;
    }
    return MathMin(origin + (stamp as number), now);
  }

  #build(
    event: Event,
    category: string,
    extra?: (event: Event) => Record<string, unknown>,
  ): BreadcrumbInput | undefined {
    const desc = describeTarget(event.target, this.#mask);
    // THE SECURE-FIELD EXCLUSION (the same call `input-source.ts` makes for a keystroke).
    //
    // `focus` on a sensitive field is the case that forced the decision: no CONTENT leaks (keystrokes
    // there are already withheld and the descriptor is already collapsed to `{tag, masked}`), but the
    // trail would still say "the user was in the password box", and the RHYTHM of repeated
    // focus/change pairs on one masked field is itself a side channel — it counts retries, and pairs
    // with the network trail to say which submission was the failed one. `masked` already means "we
    // may report nothing about this element", so the breadcrumb is dropped OUTRIGHT rather than
    // emitted with a tag-only descriptor. Applied to every signal (change/submit/focus/invalid/dialog/popover), not just focus: `change` on a
    // masked field leaks the same rhythm, and `submit` reaches here masked only when the app put the
    // whole form under its mask selector — i.e. explicitly asked for exactly this.
    //
    // The trail still shows the surrounding interaction (the submit, the next field), so the user
    // journey survives; only the masked element's participation is withheld.
    if (desc.masked === true) {
      return undefined;
    }
    const data: Record<string, unknown> = {};
    if (desc.id !== undefined) data['view.id'] = desc.id;
    if (desc.class !== undefined) data['view.class'] = desc.class;
    if (desc.tag !== undefined) data['view.tag'] = desc.tag;
    if (extra !== undefined) ObjectAssign(data, extra(event));
    return {
      type: 'user', // Android's literal `entry.type = "user"` — user-ORIGINATED, not the `user.*` stream
      category,
      level: 'info',
      timestamp: this.#eventTime(event),
      // Omitted rather than sent empty when the target is not an element (nothing describable), the way
      // Android omits each absent `view.*` key.
      ...(ObjectKeys(data).length > 0 ? { data } : {}),
    };
  }

  #dispatch(
    category: string,
    extra?: (event: Event) => Record<string, unknown>,
    accepts?: (event: Event) => boolean,
  ): (event: Event) => void {
    return (event) => {
      try {
        if (accepts !== undefined && !accepts(event)) return;
        const crumb = this.#build(event, category, extra);
        if (crumb !== undefined) this.emit('breadcrumb', crumb);
      } catch {
        // Observe-only: a throwing event/target/selector must never disrupt the application.
      }
    };
  }

  protected onActivate(): void {
    // A label of a field flipped away from a sensitive `type` (show-password) stays withheld: see sensitive-latch-watch.ts.
    this.#unwatch = watchSensitiveTypeFlips(this.#sensitiveWatch);
    for (const type of ObjectKeys(this.#handlers) as DomSignal[]) {
      this.#target?.addEventListener(type, this.#handlers[type] as (e: Event) => void, ADD_OPTIONS);
    }
  }

  protected override onDeactivate(): void {
    this.#unwatch?.();
    this.#unwatch = undefined;
    for (const type of ObjectKeys(this.#handlers) as DomSignal[]) {
      this.#target?.removeEventListener(
        type,
        this.#handlers[type] as (e: Event) => void,
        REMOVE_OPTIONS,
      );
    }
  }
}

function tagOf(node: unknown): string | undefined {
  const tag = (node as { tagName?: unknown } | null)?.tagName;
  return typeof tag === 'string' ? tag.toLowerCase() : undefined;
}

// `popover` is an enumerated attribute whose mere presence marks a popover (`<details>` has none).
function hasPopoverAttribute(node: unknown): boolean {
  const has = (node as { hasAttribute?: (name: string) => boolean } | null)?.hasAttribute;
  return typeof has === 'function' && has.call(node, 'popover') === true;
}

// Feature detection off the host global; a throwing/absent global just means unsupported.
function detectSupport(): { dialog: boolean; popover: boolean } {
  return {
    dialog:
      hostRead(
        () =>
          typeof (globalThis as { HTMLDialogElement?: unknown }).HTMLDialogElement === 'function',
      ) === true,
    popover:
      hostRead(
        () =>
          'popover' in (globalThis as { HTMLElement: { prototype: object } }).HTMLElement.prototype,
      ) === true,
  };
}

// `performance.timeOrigin` off the host global; a throwing/absent `performance` just means no origin.
function readTimeOrigin(): number | undefined {
  try {
    return (globalThis as { performance?: { timeOrigin?: number } }).performance?.timeOrigin;
  } catch {
    return undefined;
  }
}

export function createUiBreadcrumbSource(
  env: UiBreadcrumbEnv = {},
): Interceptor<{ breadcrumb: BreadcrumbInput }> {
  const target = env.target ?? hostGlobal<UiEventTarget>('document');
  const origin = env.timeOrigin ?? readTimeOrigin();
  return new UiBreadcrumbSourceImpl(
    target,
    env.maskSelector ?? '[data-bugsee-hidden]',
    env.now ?? Date.now,
    origin,
    { ...detectSupport(), ...env.supports },
    env.sensitiveWatch,
  );
}

/**
 * The capture provider that pumps a {@link UiBreadcrumbSource} into `client.addBreadcrumb` — the seam
 * that runs the app's breadcrumb filter and adds the `breadcrumbs` entry.
 *
 * GATED TWICE, by two different options:
 *  - `captureInteractions` gates this PROVIDER (`controllingOption`): turning it off keeps meaning "the SDK
 *    does not watch what I click and type", whatever stream the observation lands on. A user who set
 *    `captureInteractions: false` gets no change/submit/focus/invalid/dialog/popover record.
 *  - `captureBreadcrumbs` (Android `Options.CaptureBreadcrumbs`) gates the SINK: every breadcrumb enters
 *    through `client.addBreadcrumb`, which drops it when that option is off. That switch is applied by the
 *    client rather than by this provider because it covers the application's own `addBreadcrumb` calls as
 *    well, exactly as on Android. (Android additionally names the option on its gesture-breadcrumb
 *    provider; here the client-level gate subsumes that.)
 *
 * Being a provider (rather than a bare subscription in `launch()`) also buys the coordinator lifecycle:
 * the listeners detach on pause/stop with every other capture provider.
 */
class UiBreadcrumbProvider extends CaptureProviderBase {
  readonly name = 'ui-breadcrumbs';
  readonly controllingOption = BugseeOption.CaptureInteractions;
  readonly #source: UiBreadcrumbSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #blackout: BlackoutGate | undefined;
  #off: (() => void) | null = null;

  constructor(
    source: UiBreadcrumbSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    blackout?: BlackoutGate,
  ) {
    super();
    this.#source = source;
    this.#sink = sink;
    this.#blackout = blackout;
  }

  protected onStart(): void {
    this.#off = this.#source.on('breadcrumb', (crumb) => {
      // Blackout: interaction breadcrumbs (keyboard/focus/change/submit) are visual capture — dropped.
      if (this.#blackout?.isActive() !== true) {
        this.#sink(crumb);
      }
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
  }
}

export function createUiBreadcrumbProvider(
  source: UiBreadcrumbSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  blackout?: BlackoutGate,
): CaptureProvider {
  return new UiBreadcrumbProvider(source, sink, blackout);
}

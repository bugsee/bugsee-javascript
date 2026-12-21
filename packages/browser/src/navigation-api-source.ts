import {
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  errorName,
  getOrCreateInterceptor,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import {
  BugseeOption,
  sanitizeErrorMessage,
  sanitizeLocationUrl,
  unfinishedSecretStart,
} from '@bugsee/protocol';
import { reportGuarded } from '@bugsee/util';

// Browser NAVIGATION-API DIAGNOSTICS SOURCE — what the Navigation API knows that route detection (`navigation-source.ts`)
// does not, as breadcrumbs. Purely ADDITIVE: it never touches how SPA route changes are detected.
//
//  - `navigateerror` → a `navigation.error` breadcrumb: a client-side navigation FAILED (a rejected `intercept()` handler).
//    It carries the sanitized destination, the error's class (core's `errorName`) and the (sanitized) message. An `AbortError`
//    (superseded or stopped) is deliberately NOT recorded: routers cause it on every route change. `navigateerror`
//    fires only for navigations routed through `navigation` / `intercept()`; a router that uses `history.pushState`
//    directly is not covered.
//  - `navigation.activation` (`navigationType`, `from`/`entry`) → a `navigation.activation` breadcrumb: HOW this page was
//    reached (`reload`, `traverse`, `push`, `replace`). Recorded once when the capture starts, and again whenever
//    `pagereveal` (or, in Firefox, a persisted `pageshow`) shows a NEW activation (a back/forward-cache restore). "The user hit reload after the error" becomes visible.
//
// PRIVACY. Every URL goes through `sanitizeLocationUrl`, the error message through `sanitizeLocationUrl` (quoted addresses) and `sanitizeErrorMessage`, the message is
// clipped to 300 characters (a URL is bounded by the sanitizer's own limit). The event's `error` is read for its class and `message` only (never kept); navigation `state` is never read. Self-skips where `window.navigation` is absent (Chrome < 102, Firefox < 147, Safari < 26.2); the
// activation part also where `navigation.activation` is (Chrome < 123).

/** Longest error message kept; an error can quote arbitrary text. */
const MAX_MESSAGE = 300;

export interface NavigationErrorDetail {
  /** Sanitized address the failed navigation was heading to; `''` when it could not be learned. */
  destination: string;
  /** The error's class (`TypeError`, …; a thrown primitive is `String`, …). */
  errorName: string;
  /** The error's message, sanitized and clipped; `''` when none. */
  message: string;
}

export interface NavigationActivationDetail {
  /** `push` | `replace` | `reload` | `traverse`; `''` when the browser reported anything else. */
  navigationType: string;
  /** Sanitized address of the entry navigated away from (`''` on a first load or when unknown). */
  from: string;
  /** Sanitized address of the entry the page was activated at (`''` when unknown). */
  entry: string;
}

export type NavigationApiSource = EventSubscribable<{
  error: NavigationErrorDetail;
  activation: NavigationActivationDetail;
}> & {
  /**
   * Read `navigation.activation` now and emit it, unless that same activation was already emitted. `force` re-emits it: a
   * new capture session (the source outlives a relaunch on the carrier) must record how ITS page was loaded.
   */
  reportActivation(force?: boolean): void;
};

interface EntryLike {
  readonly url?: string | null;
}
interface NavigationLike {
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
  readonly activation?: {
    readonly navigationType?: string;
    readonly from?: EntryLike | null;
    readonly entry?: EntryLike | null;
  } | null;
}
interface TargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** Injected surfaces (the window's `navigation` and the window itself for `pagereveal`). Absent → self-skip. */
export interface NavigationApiEnv {
  navigation?: NavigationLike;
  target?: TargetLike;
}

const url = (value: unknown): string =>
  typeof value === 'string' && value !== '' ? sanitizeLocationUrl(value) : '';
const NAV_TYPES = new Set(['push', 'replace', 'reload', 'traverse']);

/** Bounds the work on a hostile message; the clip to {@link MAX_MESSAGE} happens AFTER sanitizing. */
const MAX_RAW_MESSAGE = 8192;

/**
 * The message, sanitized and THEN clipped (a secret cut in half no longer matches the sanitizer). Only a message past the
 * input bound is cut first, and then backed off before any secret the cut would leave half-written.
 */
const messageOf = (error: unknown): string => {
  const raw = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof raw !== 'string') return '';
  let text = raw;
  if (text.length > MAX_RAW_MESSAGE) {
    text = text.slice(0, MAX_RAW_MESSAGE);
    const unfinished = unfinishedSecretStart(text);
    if (unfinished >= 0) text = text.slice(0, unfinished);
  }
  // A quoted address gets the PAGE-address policy (it knows the location-only keys such as `sid`), then the message pass.
  const pageSafe = text.replace(/\S+/g, (token) =>
    isAddress(token) ? sanitizeLocationUrl(token) : token,
  );
  return sanitizeErrorMessage(pageSafe).slice(0, MAX_MESSAGE);
};
/** The error's class, by core's one policy (never a free-text `name` such as a file's or a person's). */
const CLASS_NAME = /^[A-Za-z_$][\w$]*$/;
const nameOf = (error: unknown): string => {
  const name = errorName(error);
  // Core keeps a REAL error's `name` verbatim (free text included: `e.name = 'Jane Doe'`); a class label is an identifier.
  return CLASS_NAME.test(name) ? sanitizeErrorMessage(name) : 'Error';
};
const MAX_PENDING = 8;
interface SignalLike {
  aborted?: boolean;
  addEventListener?(type: 'abort', listener: () => void): void;
}
interface PendingNavigation {
  url: string;
  signal: SignalLike | undefined;
  /** When (in {@link NavigationApiSourceImpl}'s abort order) the signal aborted; unknown for a signal that gave no event. */
  abortedAt?: number;
}
/** A token that is an address: absolute (`://`) or a relative reference carrying a query or fragment (`/p?sid=1`, `p?sid=1`, `?sid=1`, `#state=1`). */
const isAddress = (token: string): boolean =>
  token.includes('://') || token.includes('?') || token.includes('#');

class NavigationApiSourceImpl extends InterceptorBase<{
  error: NavigationErrorDetail;
  activation: NavigationActivationDetail;
}> {
  readonly name = 'browser-navigation-api';
  readonly #navigation: NavigationLike | undefined;
  readonly #target: TargetLike | undefined;
  /**
   * The navigations seen that have not finished (not only intercepted ones), oldest first: `navigateerror` itself does not say where its
   * navigation was going. A failure belongs to the entry whose `signal` aborted MOST RECENTLY (the failing navigation's
   * signal aborts just before `navigateerror` fires; a navigation that was never intercepted and was cancelled earlier
   * never gets a terminal event and aborted before it). Bounded, so a page that never finishes a navigation cannot grow it.
   */
  #pending: Array<PendingNavigation> = [];
  /** Counts aborts in the order they happen, so the most recent one can be told from stale ones. */
  #abortSeq = 0;
  /** An activation was already recorded for this reveal of the page (reset on `pagehide`): `pagereveal` + `pageshow` fire for one. */
  #revealed = false;
  #revealedKey = '';

  readonly #onNavigate = (event: {
    destination?: { url?: unknown };
    signal?: SignalLike;
  }): void => {
    let destination = '';
    let signal: SignalLike | undefined;
    try {
      // An app that redirects from ITS OWN `navigate` listener has this event (already aborted) reach us AFTER the
      // nested navigation's: it is no longer the one that can fail.
      signal = event?.signal;
      if (signal?.aborted === true) return;
      destination = url(event?.destination?.url);
    } catch {
      // an unreadable destination is an unknown one
    }
    const entry: PendingNavigation = { url: destination, signal };
    try {
      signal?.addEventListener?.('abort', () => {
        this.#abortSeq += 1;
        entry.abortedAt = this.#abortSeq;
      });
    } catch {
      // without the order, an aborted entry ranks oldest
    }
    this.#pending.push(entry);
    if (this.#pending.length > MAX_PENDING) this.#pending.shift();
  };
  readonly #onError = (event: { error?: unknown }): void => {
    try {
      // The failing navigation's signal is already aborted when `navigateerror` fires (Chromium, Firefox, WebKit). With no
      // aborted entry it is one we never saw (the app redirected from its own listener): an unfinished entry is another
      // navigation's, so the destination is unknown. Only an event with no signal at all (a minimal environment) falls
      // back to the newest.
      let index = -1;
      let latest = -1;
      this.#pending.forEach((entry, at) => {
        const rank = entry.signal?.aborted === true ? (entry.abortedAt ?? 0) : -1;
        if (rank > latest) {
          latest = rank;
          index = at;
        }
      });
      if (index === -1) index = this.#pending.findLastIndex((entry) => entry.signal === undefined);
      const [spent] = index === -1 ? [] : this.#pending.splice(index, 1);
      const errorClass = nameOf(event?.error);
      // An `AbortError` is a navigation that was superseded or stopped, which routers do on every route change (a
      // `pushState` and `replaceState` back to back, in either order, abort the first in all three engines, though its URL took effect):
      // not a failure, so no breadcrumb.
      if (errorClass === 'AbortError') return;
      this.emit('error', {
        destination: spent?.url ?? '',
        errorName: errorClass,
        message: messageOf(event?.error),
      });
    } catch {
      // observe-only
    }
  };
  readonly #onSuccess = (): void => {
    this.#pending.pop(); // that navigation is over: a later error is not about it
  };
  readonly #onPageHide = (): void => {
    this.#revealed = false;
  };
  readonly #onPageReveal = (): void => this.reportActivation();
  /** Firefox has no `pagereveal`: a back/forward-cache restore (`persisted`) is its only sign of a new activation. */
  readonly #onPageShow = (event?: { persisted?: boolean }): void => {
    if (event?.persisted === true) this.reportActivation();
  };

  constructor(env: NavigationApiEnv) {
    super();
    this.#navigation = env.navigation;
    this.#target = env.target;
  }

  reportActivation(force = false): void {
    try {
      const activation = this.#navigation?.activation;
      if (activation === undefined || activation === null) return;
      const detail = {
        navigationType: NAV_TYPES.has(activation.navigationType as string)
          ? (activation.navigationType as string)
          : '',
        from: url(activation.from?.url),
        entry: url(activation.entry?.url),
      };
      // The same reveal reports once (`pagereveal` + `pageshow`), and not by object identity: a browser may update the one
      // `NavigationActivation` in place. A reveal with different values is a new activation even without a `pagehide` in
      // between (a prerendered page the user then opens has its real activation set at that moment).
      const key = `${detail.navigationType}\u0000${detail.from}\u0000${detail.entry}`;
      if (!force && this.#revealed && key === this.#revealedKey) return;
      this.#revealed = true;
      this.#revealedKey = key;
      this.emit('activation', detail);
    } catch {
      // observe-only
    }
  }

  protected onActivate(): void {
    this.#pending = []; // a navigation from an earlier activation is not this one's
    this.#navigation?.addEventListener('navigate', this.#onNavigate);
    this.#navigation?.addEventListener('navigateerror', this.#onError);
    this.#navigation?.addEventListener('navigatesuccess', this.#onSuccess);
    this.#target?.addEventListener('pagereveal', this.#onPageReveal);
    this.#target?.addEventListener('pageshow', this.#onPageShow);
    this.#target?.addEventListener('pagehide', this.#onPageHide);
  }

  protected override onDeactivate(): void {
    this.#navigation?.removeEventListener('navigate', this.#onNavigate);
    this.#navigation?.removeEventListener('navigateerror', this.#onError);
    this.#navigation?.removeEventListener('navigatesuccess', this.#onSuccess);
    this.#target?.removeEventListener('pagereveal', this.#onPageReveal);
    this.#target?.removeEventListener('pageshow', this.#onPageShow);
    this.#target?.removeEventListener('pagehide', this.#onPageHide);
  }
}

export function createNavigationApiSource(
  env: NavigationApiEnv = {},
): Interceptor<{ error: NavigationErrorDetail; activation: NavigationActivationDetail }> &
  NavigationApiSource {
  return new NavigationApiSourceImpl(env);
}

const hasFns = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Record<string, unknown>).addEventListener === 'function' &&
  typeof (value as Record<string, unknown>).removeEventListener === 'function';

/**
 * The navigation-API source of one injected window, shared through the carrier under `browser-navigation-api`. Returns
 * undefined where the window has no Navigation API (the feature self-skips) or reading it throws (reported, never raised).
 */
export function navigationApiSourceFor(
  win: object | undefined,
  options: { carrier?: object; onError?: (error: unknown) => void } = {},
):
  | (Interceptor<{ error: NavigationErrorDetail; activation: NavigationActivationDetail }> &
      NavigationApiSource)
  | undefined {
  if (win === undefined) return undefined;
  try {
    const navigation = (win as { navigation?: unknown }).navigation;
    if (!hasFns(navigation)) return undefined;
    return getOrCreateInterceptor(
      'browser-navigation-api',
      () =>
        createNavigationApiSource({
          navigation: navigation as NavigationLike,
          ...(hasFns(win) ? { target: win as TargetLike } : {}),
        }),
      options.carrier,
    ) as ReturnType<typeof createNavigationApiSource>;
  } catch (error) {
    reportGuarded(options.onError, error);
    return undefined;
  }
}

export function navigationErrorBreadcrumb(detail: NavigationErrorDetail): BreadcrumbInput {
  const what = detail.errorName === '' ? 'Error' : detail.errorName;
  const to = detail.destination === '' ? '' : ` to ${detail.destination}`;
  return {
    type: 'error',
    category: 'navigation.error',
    level: 'error',
    message: `Navigation${to} failed: ${what}${detail.message === '' ? '' : `: ${detail.message}`}`,
    data: {
      destination: detail.destination,
      errorName: detail.errorName,
      message: detail.message,
    },
  };
}

export function navigationActivationBreadcrumb(
  detail: NavigationActivationDetail,
): BreadcrumbInput {
  return {
    type: 'navigation',
    category: 'navigation.activation',
    level: 'info',
    message: `Page activated by ${detail.navigationType === '' ? 'navigation' : detail.navigationType}`,
    data: { navigationType: detail.navigationType, from: detail.from, entry: detail.entry },
  };
}

/** Pumps the source into `client.addBreadcrumb`. Gated by `captureBreadcrumbs`. */
class NavigationApiProvider extends CaptureProviderBase {
  readonly name = 'navigation-api';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: NavigationApiSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  #offs: Array<() => void> = [];

  constructor(source: NavigationApiSource, sink: (breadcrumb: BreadcrumbInput) => void) {
    super();
    this.#source = source;
    this.#sink = sink;
  }

  protected onStart(): void {
    this.#offs = [
      this.#source.on('error', (d) => this.#sink(navigationErrorBreadcrumb(d))),
      this.#source.on('activation', (d) => this.#sink(navigationActivationBreadcrumb(d))),
    ];
    this.#source.reportActivation(true); // the launch-time read; `pagereveal` reports later ones
  }

  protected override onStop(): void {
    for (const off of this.#offs) off();
    this.#offs = [];
  }
}

export function createNavigationApiProvider(
  source: NavigationApiSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
): CaptureProvider {
  return new NavigationApiProvider(source, sink);
}

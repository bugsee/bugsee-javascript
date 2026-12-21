import {
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  getOrCreateInterceptor,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption, isSensitiveKey, REDACTED } from '@bugsee/protocol';
import { ArrayIsArray, reportGuarded } from '@bugsee/util';
import { DEVICE_ID_COOKIE_NAME } from './device-id';

// Browser COOKIE-CHANGE SOURCE (opt-in, `captureCookieChanges`) — `cookieStore` `change` events → a `cookie.change`
// breadcrumb. "The user got logged out at random" is often a session cookie another script (or a sibling subdomain)
// deleted or overwrote; this says WHICH cookie changed, and when.
//
// PRIVACY. NAMES ONLY: a cookie's `value` is never read. A cookie name can still reveal the vendor stack (or hold a secret),
// which is why this is opt-in and why a name that the repo's key denylist (`isSensitiveKey`, the one the network sanitizer
// uses) flags is recorded as `<redacted>` (the change is still visible). Names, domains and paths are clipped. The SDK's own
// cookie (the device id) is never recorded. A page can dispatch its own event: only trusted ones count. The volume is capped
// (per event and per interval). `domain`/`path`/`session` are included only when the engine reports them (Chromium reports them, on deletions too, though a deletion has no expiry; Firefox/WebKit report none).
// Self-skips where `window.cookieStore` is absent (Chromium 87+, Firefox 140+, Safari 18.4+).

const MAX_NAME = 64;
const MAX_SCOPE = 100;
/** Names remembered as possible values (see `entryOf`). */
const MAX_HIDDEN = 50;
/** Cookies reported per event, per list: a `change` event can carry every cookie of a bulk clear. */
const MAX_PER_EVENT = 10;
/** At most this many breadcrumbs per {@link WINDOW_MS}; the rest are counted and reported on the next one. */
const MAX_PER_WINDOW = 20;
const WINDOW_MS = 10_000;

export interface CookieChangeEntry {
  /** The cookie's name (clipped), or `<redacted>` when the name looks like a secret. Never the value. */
  name: string;
  /** The `Domain` attribute; absent for a host-only cookie or an engine that does not report it. */
  domain?: string;
  /** The `Path` attribute; absent when the engine does not report it. */
  path?: string;
  /** True for a cookie with no expiry (browser session), false for a persistent one; absent when not reported (deletions, Firefox, WebKit). */
  session?: boolean;
}

export interface CookieChangeDetail {
  changed: CookieChangeEntry[];
  deleted: CookieChangeEntry[];
  /** How many cookies beyond the per-event cap were left out. */
  omitted: number;
}

export type CookieChangeSource = EventSubscribable<{ change: CookieChangeDetail }>;

interface CookieStoreLike {
  addEventListener(type: 'change', listener: (event: never) => void): void;
  removeEventListener(type: 'change', listener: (event: never) => void): void;
}

const clip = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

const entryOf = (
  item: unknown,
  changed: boolean,
  hidden: Set<string>,
): CookieChangeEntry | undefined => {
  const raw = item as {
    name?: unknown;
    value?: unknown;
    domain?: unknown;
    path?: unknown;
    expires?: unknown;
  } | null;
  const name = raw?.name;
  // A cookie without a name is `value` only: Chromium/Firefox report it as name '' (nothing to show).
  if (typeof name !== 'string' || name === '' || name === DEVICE_ID_COOKIE_NAME) return undefined;
  // WebKit reports a nameless cookie (`document.cookie = 'secretvalue'`) as name = the VALUE with an empty value, so a
  // changed cookie with an empty value cannot be told from one: its name is not shown (the change still is). Firefox
  // entries have the same lean shape, so this costs a cleared `foo=` cookie its name there too; Chromium entries carry
  // `path` and report a nameless cookie as name '' (skipped above), so an empty value there is a real cookie. Only the
  // emptiness of `value` is tested, never its content. Its later DELETION carries a name alone, so the names hidden here are
  // remembered (bounded) and hidden again; a nameless cookie that was set before the capture started cannot be recognised.
  if (changed) {
    if (raw?.value === '' && typeof raw.path !== 'string') {
      hidden.delete(name);
      hidden.add(name);
      if (hidden.size > MAX_HIDDEN) hidden.delete(hidden.values().next().value as string);
    } else hidden.delete(name);
  }
  return {
    name: hidden.has(name) || isSensitiveKey(name) ? REDACTED : clip(name, MAX_NAME),
    // Only what the engine reported: Firefox/WebKit entries carry `name` + `value` alone, and a deletion has no expiry.
    ...(typeof raw?.domain === 'string' ? { domain: clip(raw.domain, MAX_SCOPE) } : {}),
    ...(typeof raw?.path === 'string' ? { path: clip(raw.path, MAX_SCOPE) } : {}),
    ...(raw?.expires === null
      ? { session: true }
      : typeof raw?.expires === 'number'
        ? { session: false }
        : {}),
  };
};

const entriesOf = (
  list: unknown,
  changed: boolean,
  hidden: Set<string>,
): { entries: CookieChangeEntry[]; omitted: number } => {
  if (!ArrayIsArray(list)) return { entries: [], omitted: 0 };
  const entries: CookieChangeEntry[] = [];
  let omitted = 0;
  for (const item of list) {
    const entry = entryOf(item, changed, hidden);
    if (entry === undefined) continue;
    if (entries.length < MAX_PER_EVENT) entries.push(entry);
    else omitted += 1;
  }
  return { entries, omitted };
};

class CookieChangeSourceImpl extends InterceptorBase<{ change: CookieChangeDetail }> {
  readonly name = 'browser-cookie-changes';
  readonly #store: CookieStoreLike;
  /** Names that may really be a cookie VALUE (WebKit's nameless cookies), hidden on their deletion too. */
  readonly #hidden = new Set<string>();

  // Observe-only: reading a hostile event can never throw into the app's dispatch.
  readonly #onChange = (event: unknown): void => {
    try {
      const e = event as { isTrusted?: unknown; changed?: unknown; deleted?: unknown };
      if (e.isTrusted === false) return;
      const changed = entriesOf(e.changed, true, this.#hidden);
      const deleted = entriesOf(e.deleted, false, this.#hidden);
      if (changed.entries.length === 0 && deleted.entries.length === 0) return;
      this.emit('change', {
        changed: changed.entries,
        deleted: deleted.entries,
        omitted: changed.omitted + deleted.omitted,
      });
    } catch {
      // observe-only
    }
  };

  constructor(store: CookieStoreLike) {
    super();
    this.#store = store;
  }

  protected onActivate(): void {
    this.#store.addEventListener('change', this.#onChange);
  }

  protected override onDeactivate(): void {
    this.#store.removeEventListener('change', this.#onChange);
  }
}

export function createCookieChangeSource(
  store: CookieStoreLike,
): Interceptor<{ change: CookieChangeDetail }> {
  return new CookieChangeSourceImpl(store);
}

const hasFns = (value: unknown): value is CookieStoreLike =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Record<string, unknown>).addEventListener === 'function' &&
  typeof (value as Record<string, unknown>).removeEventListener === 'function';

/**
 * The cookie-change source of one injected window, shared through the carrier. Undefined where the window has no
 * `cookieStore` (the feature self-skips) or reading it throws (reported, never raised).
 */
export function cookieChangeSourceFor(
  win: object | undefined,
  options: { carrier?: object; onError?: (error: unknown) => void } = {},
): (Interceptor<{ change: CookieChangeDetail }> & CookieChangeSource) | undefined {
  if (win === undefined) return undefined;
  try {
    const store = (win as { cookieStore?: unknown }).cookieStore;
    if (!hasFns(store)) return undefined;
    return getOrCreateInterceptor(
      'browser-cookie-changes',
      () => createCookieChangeSource(store),
      options.carrier,
    ) as Interceptor<{ change: CookieChangeDetail }> & CookieChangeSource;
  } catch (error) {
    reportGuarded(options.onError, error);
    return undefined;
  }
}

export function cookieChangeBreadcrumb(detail: CookieChangeDetail, dropped = 0): BreadcrumbInput {
  const names = (list: CookieChangeEntry[]): string => list.map((c) => c.name).join(', ');
  const parts = [
    ...(detail.changed.length > 0 ? [`set ${names(detail.changed)}`] : []),
    ...(detail.deleted.length > 0 ? [`deleted ${names(detail.deleted)}`] : []),
  ];
  return {
    type: 'system',
    category: 'cookie.change',
    level: 'info',
    message: `Cookie ${parts.join('; ')}`,
    data: {
      changed: detail.changed,
      deleted: detail.deleted,
      omitted: detail.omitted,
      ...(dropped > 0 ? { suppressed: dropped } : {}),
    },
  };
}

/** Pumps the source into `client.addBreadcrumb`, at most {@link MAX_PER_WINDOW} per {@link WINDOW_MS}. Gated by `captureBreadcrumbs`. */
class CookieChangeProvider extends CaptureProviderBase {
  readonly name = 'cookie-changes';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: CookieChangeSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #now: () => number;
  #off: (() => void) | undefined;
  #windowStart = 0;
  #sent = 0;
  #dropped = 0;

  constructor(
    source: CookieChangeSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    now: () => number,
  ) {
    super();
    this.#source = source;
    this.#sink = sink;
    this.#now = now;
  }

  protected onStart(): void {
    this.#windowStart = 0;
    this.#sent = 0;
    this.#dropped = 0;
    this.#off = this.#source.on('change', (detail) => {
      const at = this.#now();
      if (this.#sent === 0 || at - this.#windowStart >= WINDOW_MS) {
        this.#windowStart = at;
        this.#sent = 0;
      }
      if (this.#sent >= MAX_PER_WINDOW) {
        this.#dropped += 1;
        return;
      }
      this.#sent += 1;
      const dropped = this.#dropped;
      this.#dropped = 0;
      this.#sink(cookieChangeBreadcrumb(detail, dropped));
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = undefined;
  }
}

export function createCookieChangeProvider(
  source: CookieChangeSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  now: () => number = () => Date.now(),
): CaptureProvider {
  return new CookieChangeProvider(source, sink, now);
}

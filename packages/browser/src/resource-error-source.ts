import { type Interceptor, InterceptorBase, neverThrow, nextCarrierId } from '@bugsee/core';
import { type NetworkEvent, type NetworkStage, sanitizeUrl } from '@bugsee/protocol';
import { ArrayIsArray } from '@bugsee/util';

// Browser RESOURCE-LOAD-FAILURE SOURCE (#492). A broken <img>, a 404 <script>/<link rel=stylesheet>, a media
// element the browser cannot decode: each fires `error` ON THE ELEMENT, and that event does NOT bubble, so the
// window `error` detector (bubble phase) never sees it. A CAPTURE-phase listener on `window` does.
//
// Destination: a `network` entry (the viewer's failed-request UI), fed to a network capture provider of its own
// (same class as the umbrella's), so redaction (`sanitizeUrl`, the user's network filter, `captureNetwork`) is the ONE
// existing seam — the one exception is an address past the length clip, which gets that same `sanitizeUrl` BEFORE the clip (#700), and nothing bypasses it. Mechanism is `fetch` (the contract has
// no resource-load value; a new one is a protocol change). It rides its OWN provider, never the umbrella: the HTTP-error
// detector and APM spans treat a `fetch` entry as a real request.
//
// NOT seen (verified in all three engines): element `error` events are not composed, so a failing <img> inside a shadow
// root never reaches the window, nor does a detached `new Image()`; and an <iframe> whose page is a 404 fires `load`, so
// the iframe kind reports only where an engine fires `error` (a refused connection, in Firefox). A module script whose
// own import fails is reported against the script element's URL.
//
// No double reporting: fetch/XHR failures never fire element `error` events, and a window-level script error has
// `target === window` (not an element) and is left to the window error detector.

/** Element kinds reported, keyed by upper-case tag name. */
const KINDS: Readonly<Record<string, string>> = {
  IMG: 'img',
  SCRIPT: 'script',
  LINK: 'link',
  VIDEO: 'video',
  AUDIO: 'audio',
  SOURCE: 'source',
  IFRAME: 'iframe',
};

/** `<link rel>` values that load a resource (an `icon`/`canonical` link failing is not worth an entry). */
const LOADING_RELS: readonly string[] = ['stylesheet', 'preload', 'modulepreload'];

/** Reports per URL within this window collapse to one (a broken image repeated across a list). */
export const RESOURCE_ERROR_THROTTLE_MS = 10_000;
/** Distinct URLs remembered for the throttle; the oldest is forgotten first. */
export const RESOURCE_ERROR_MAX_URLS = 200;
/** Longest URL kept (a data: URI is cut to its header first, so this only bounds a pathological http URL). */
const MAX_URL_LENGTH = 2048;

/** The address as reported. One within the bound is left to the network provider's own sanitizer (a user filter, or `captureNetworkDefaultSanitizer: false`,
 *  decides there). One PAST the bound is sanitized WHOLE, then clipped (#700): a cut taken first can land inside a secret (a JWT, a long token) and leave a
 *  partial the sanitizer's shape rules no longer match, so the head of the secret would ship. */
const reportable = (raw: string): string =>
  raw.length <= MAX_URL_LENGTH ? raw : sanitizeUrl(raw).slice(0, MAX_URL_LENGTH);

interface PerformanceLike {
  getEntriesByName(name: string, type?: string): ArrayLike<unknown>;
  getEntriesByType?(type: string): ArrayLike<unknown>;
  now?(): number;
}

/** The `FontFace` fields read (a loading failure carries no URL). */
export interface FontFaceLike {
  family?: unknown;
  style?: unknown;
  weight?: unknown;
  status?: unknown;
}

/** `document.fonts` (`FontFaceSet`): `loadingerror` fires with the failed faces (#505); `forEach` lists the faces already failed. */
export interface FontFaceSetLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  forEach?(callback: (face: FontFaceLike) => void): void;
}

/** Injected browser surfaces (the real window by default in launch). */
export interface ResourceErrorEnv {
  addEventListener(type: string, listener: (event: Event) => void, options?: boolean): void;
  removeEventListener(type: string, listener: (event: Event) => void, options?: boolean): void;
  performance?: PerformanceLike;
  /** `document.fonts`, where the engine has it (Chrome 35, Firefox 41, Safari 10). */
  fonts?: FontFaceSetLike;
}

export interface ResourceErrorSourceOptions {
  now?: () => number;
  /** The realm carrier the `r<n>` ids count on (default `globalThis`): a relaunch in the same document continues the sequence. */
  carrier?: object;
  /** Failures that fired while `launch()` was still running (nobody listened yet), already snapshotted when they fired:
   *  replayed, in order, on activation. */
  early?: { take(): ResourceFailure[] };
}

/** One failed load, read off the element AT THE MOMENT IT FAILED (an `onerror` fallback may rewrite `src` right after). */
export interface ResourceFailure {
  kind: string;
  /** The reported address (bounded). */
  url: string;
  /** The full, unclipped address: the throttle / de-duplication key and the resource-timing lookup name. */
  key: string;
  at: number;
  status?: number;
  media?: string;
  /** A web font that failed: which face (the page's own `@font-face` descriptors). */
  font?: string;
}

interface ElementLike {
  tagName?: unknown;
  nodeType?: unknown;
  rel?: unknown;
  src?: unknown;
  currentSrc?: unknown;
  href?: unknown;
  error?: { code?: unknown; message?: unknown } | null;
  getAttribute?(name: string): string | null;
}

/** The address the element tried to load; a data:/blob: URL is reduced to its header and a javascript: URL to its scheme (never a payload). */
function urlOf(el: ElementLike): { url: string; key: string } | undefined {
  // An EMPTY (or absent) attribute is no load at all, yet the `src`/`href` PROPERTY of `src=""` resolves to the page's own
  // URL (and `currentSrc` is ''): reading the property alone would report the page as a failed resource.
  // A BLANK attribute is no load whatever `currentSrc` says: a media element that loaded fine and is then cleared
  // (`audio.src = ''`) fires `error` with `currentSrc` still the old, working URL. An ABSENT attribute is fine when the
  // browser chose the address itself (`<video>` fed by <source> children, a `srcset`-only image).
  const attr = el.getAttribute?.(String(el.tagName).toUpperCase() === 'LINK' ? 'href' : 'src');
  if (el.getAttribute !== undefined) {
    const hasCurrent = typeof el.currentSrc === 'string' && el.currentSrc !== '';
    if (attr === null || attr === undefined ? !hasCurrent : attr.trim() === '') {
      return undefined;
    }
  }
  const raw = [el.currentSrc, el.src, el.href].find((v) => typeof v === 'string' && v !== '');
  if (typeof raw !== 'string') {
    return undefined;
  }
  // `javascript:` has no header/payload split: its whole body is script text, so only the scheme survives.
  if (/^javascript:/i.test(raw)) {
    return { url: 'javascript:', key: 'javascript:' };
  }
  // A blob: URL carries no payload (an origin and an id), so it is kept whole; only data: has one to cut.
  if (/^data:/i.test(raw)) {
    const comma = raw.indexOf(',');
    const header = (comma === -1 ? raw : raw.slice(0, comma + 1)).slice(0, 64);
    return { url: header, key: header };
  }
  // `key` is the FULL address: resource timing names entries by it, and two long URLs sharing a prefix are distinct failures.
  return { url: reportable(raw), key: raw };
}

/** HTTP failure status (>= 400) of the matching resource-timing entry (Chrome 109+, Firefox 129+); undefined elsewhere. */
function statusOf(perf: PerformanceLike | undefined, url: string): number | undefined {
  try {
    const entries = perf?.getEntriesByName(url, 'resource');
    if (entries === undefined || entries.length === 0) {
      return undefined;
    }
    const status = (entries[entries.length - 1] as { responseStatus?: unknown }).responseStatus;
    // A FAILURE status only: a 200 here means the element failed for another reason (an undecodable image, a module
    // script whose own import 404'd), and a success status on a failed entry would mislead.
    return typeof status === 'number' && status >= 400 ? status : undefined;
  } catch {
    return undefined;
  }
}

/** `MediaError` of a media element, as `MediaError N: message`. (A failing `<source>` sets none on its parent: the
 *  browser just tries the next source, so it carries no media detail.) */
function mediaErrorOf(el: ElementLike): string | undefined {
  const err = el.error;
  if (err === null || err === undefined || typeof err.code !== 'number') {
    return undefined;
  }
  return typeof err.message === 'string' && err.message !== ''
    ? `MediaError ${err.code}: ${err.message}`
    : `MediaError ${err.code}`;
}

/** Read a failure off an `error` event, or undefined when it is not one to report (not an element, a kind outside the
 *  list, a non-loading <link>, no real address). Reads the element now: call it while the event is being dispatched. */
function describeFailure(
  event: Event,
  perf: PerformanceLike | undefined,
  now: () => number,
): ResourceFailure | undefined {
  const el = event.target as ElementLike | null;
  // An element only: window-level errors (target is the window, no `tagName`) belong to the window detector.
  if (
    el === null ||
    typeof el !== 'object' ||
    el.nodeType !== 1 ||
    typeof el.tagName !== 'string'
  ) {
    return undefined;
  }
  const tag = el.tagName.toUpperCase();
  const kind = KINDS[tag];
  if (kind === undefined) {
    return undefined;
  }
  if (
    tag === 'LINK' &&
    !String(el.rel)
      .toLowerCase()
      .split(/\s+/)
      .some((rel) => LOADING_RELS.includes(rel))
  ) {
    return undefined;
  }
  const address = urlOf(el);
  if (address === undefined) {
    return undefined;
  }
  const { url, key } = address;
  const status = statusOf(perf, key);
  const media = mediaErrorOf(el);
  return {
    kind,
    url,
    key,
    at: now(),
    ...(status !== undefined ? { status } : {}),
    ...(media !== undefined ? { media } : {}),
  };
}

/** Font file extensions: a `css`-initiated resource entry is only a font candidate when its path ends in one. */
const FONT_PATH = /\.(?:woff2?|ttf|otf|eot)$/i;
const MAX_FAMILY_LENGTH = 200;
/** A failed font's resource entry must have ended this recently (ms) to be credited to the face that just failed. */
const FONT_ENTRY_RECENCY_MS = 5000;

function fontText(value: unknown, fallback: string): string {
  // The cut must not leave half of a surrogate pair (`encodeURIComponent` throws on a lone surrogate).
  return typeof value === 'string' && value !== ''
    ? value.slice(0, MAX_FAMILY_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
    : fallback;
}

/** Every `css`-initiated font resource-timing entry with an HTTP failure status, as `{name, end}` (deduplicated by name). */
function failedFontEntries(
  perf: PerformanceLike | undefined,
): Array<{ name: string; end: number }> {
  const out: Array<{ name: string; end: number }> = [];
  try {
    const entries = perf?.getEntriesByType?.('resource');
    for (let i = 0; entries !== undefined && i < entries.length; i += 1) {
      const e = entries[i] as {
        name?: unknown;
        initiatorType?: unknown;
        responseStatus?: unknown;
        responseEnd?: unknown;
      };
      if (
        e.initiatorType === 'css' &&
        typeof e.name === 'string' &&
        typeof e.responseEnd === 'number' &&
        FONT_PATH.test(e.name.split(/[?#]/)[0] as string) &&
        typeof e.responseStatus === 'number' &&
        e.responseStatus >= 400 &&
        !out.some((o) => o.name === e.name)
      ) {
        out.push({ name: e.name, end: e.responseEnd });
      }
    }
  } catch {
    // A throwing timing API: nothing is known.
  }
  return out;
}

/** The FULL address of THE failed font, only when it is unambiguous: one failed face, and exactly one unclaimed, recent
 *  failed font entry. (A network/CORS failure has status 0, which a successful cross-origin font without
 *  Timing-Allow-Origin shares: that is not told apart, so it is never guessed.) */
function fontUrlOf(
  perf: PerformanceLike | undefined,
  faceCount: number,
  claimed: ReadonlySet<string>,
): string | undefined {
  if (faceCount !== 1) {
    return undefined;
  }
  let nowMs: unknown;
  try {
    nowMs = perf?.now?.();
  } catch {
    return undefined;
  }
  // Without a clock the entry cannot be tied to THIS failure (timing entries live as long as the page): no address.
  if (typeof nowMs !== 'number') {
    return undefined;
  }
  const candidates = failedFontEntries(perf).filter(
    (e) => !claimed.has(e.name) && nowMs - e.end <= FONT_ENTRY_RECENCY_MS,
  );
  return candidates.length === 1 ? (candidates[0] as { name: string }).name : undefined;
}

/** `encodeURIComponent` throws on a lone surrogate: such a name keeps its other characters. */
function safeEncode(text: string): string {
  try {
    return encodeURIComponent(text);
  } catch {
    return encodeURIComponent(text.replace(/[\uD800-\uDFFF]/g, ''));
  }
}

/** One failure per failed `FontFace`; with no resolvable address the entry's URL is `font-face:<family>`. */
function describeFontFailures(
  faces: readonly FontFaceLike[],
  perf: PerformanceLike | undefined,
  now: () => number,
  claimed: ReadonlySet<string> | undefined,
  /** How many faces the EVENT reported (an address needs exactly one), whether or not they are new. */
  eventSize: number,
  /** A stable number per `FontFace` object: two distinct faces with identical descriptors (other `src`/`unicode-range`) are two failures. */
  idOf: (face: FontFaceLike) => number,
): ResourceFailure[] {
  // `claimed` undefined: the face failed BEFORE the source started, so no entry can be tied to it.
  const resolved = claimed === undefined ? undefined : fontUrlOf(perf, eventSize, claimed);
  return faces.map((face) => {
    const family = fontText(face.family, 'unknown').replace(/^["']|["']$/g, '');
    const style = fontText(face.style, 'normal');
    const weight = fontText(face.weight, 'normal');
    const font = `FontFace "${family}" style=${style} weight=${weight}`;
    const url =
      (resolved === undefined ? undefined : reportable(resolved)) ??
      `font-face:${safeEncode(family)}`;
    const key = resolved ?? `font-face:${family}|${style}|${weight}#${idOf(face)}`;
    const status = statusOf(perf, key);
    return { kind: 'font', url, key, at: now(), font, ...(status !== undefined ? { status } : {}) };
  });
}

/** The most failures held before the source starts: one per distinct URL, so a repeated broken thumbnail cannot crowd out others. */
export const MAX_EARLY_RESOURCE_FAILURES = 20;

export interface EarlyResourceBuffer {
  /** Remove and return the held failures (oldest first). */
  take(): ResourceFailure[];
  /** Stop listening and drop everything held. Idempotent. */
  release(): void;
}

/**
 * Listen (capture phase) from `launch()`'s first synchronous moment, before the source exists: `launch()` is async, and an
 * element that fails meanwhile (a 404 stylesheet in the initial HTML) would otherwise be lost. Each failure is snapshotted
 * and de-duplicated by URL as it fires. A window without an event surface yields an inert buffer.
 */
export function bufferEarlyResourceErrors(
  env: Partial<ResourceErrorEnv> | undefined,
  options: { now?: () => number } = {},
): EarlyResourceBuffer {
  const now = options.now ?? ((): number => Date.now());
  const held = new Map<string, ResourceFailure>();
  const listener = (event: Event): void => {
    neverThrow(() => {
      const failure = describeFailure(event, env?.performance, now);
      if (
        failure !== undefined &&
        !held.has(failure.key) &&
        held.size < MAX_EARLY_RESOURCE_FAILURES
      ) {
        held.set(failure.key, failure);
      }
    });
  };
  let attached = false;
  try {
    // Inside the guard: reading a property of a window can itself throw (a cross-origin WindowProxy).
    if (env?.addEventListener !== undefined) {
      env.addEventListener('error', listener, true);
      attached = true;
    }
  } catch {
    // A window whose listener surface throws is simply not buffered.
  }
  return {
    take() {
      const out = [...held.values()];
      held.clear();
      return out;
    },
    release() {
      held.clear();
      if (!attached) {
        return;
      }
      attached = false;
      try {
        env?.removeEventListener?.('error', listener, true);
      } catch {
        // Nothing left to undo on a window that cannot be reached.
      }
    },
  };
}

class ResourceErrorSource extends InterceptorBase<Record<NetworkStage, NetworkEvent>> {
  readonly name = 'resource-error';
  readonly #env: ResourceErrorEnv;
  readonly #now: () => number;
  readonly #early: ResourceErrorSourceOptions['early'];
  readonly #seen = new Map<string, number>();
  readonly #carrier: object | undefined;
  /** The `error` events emitted while the source activated (the replay of failures from before `launch()`, and of fonts that had already failed). */
  #activationEvents: NetworkEvent[] = [];
  #activating = false;

  /**
   * What activation replayed. The replay reaches only the subscribers present at that moment; a subscriber that joins later
   * (a detection provider starts after the capture providers) reads it here, so it misses none of the failures from before launch.
   */
  activationReplay(): readonly NetworkEvent[] {
    return this.#activationEvents;
  }

  /** Font addresses already credited to a failure, and faces already reported (across a stop/start). */
  readonly #claimedFonts = new Set<string>();
  readonly #reportedFaces = new WeakSet<object>();
  readonly #faceIds = new WeakMap<object, number>();
  #faceCounter = 0;

  readonly #fontHandler = (event: Event): void => {
    // A page script can dispatch its own `loadingerror`: only the browser's is a failure.
    if ((event as { isTrusted?: boolean }).isTrusted === false) {
      return;
    }
    neverThrow(() => {
      const raw = (event as { fontfaces?: unknown }).fontfaces;
      const faces = ArrayIsArray(raw) ? (raw as FontFaceLike[]) : [];
      // Another face still loading may be the owner of a failed entry whose own event has not fired yet: no address then.
      this.#reportFaces(faces, this.#anyFaceLoading() ? undefined : this.#claimedFonts);
    });
  };

  readonly #handler = (event: Event): void => {
    // Contained: this runs in the page's event dispatch, and every element error lands here.
    neverThrow(() => {
      const failure = describeFailure(event, this.#env.performance, this.#now);
      if (failure !== undefined) {
        this.#report(failure);
      }
    });
  };

  constructor(env: ResourceErrorEnv, options: ResourceErrorSourceOptions) {
    super();
    this.#env = env;
    this.#now = options.now ?? (() => Date.now());
    this.#early = options.early;
    this.#carrier = options.carrier;
  }

  protected onActivate(): void {
    this.#env.addEventListener('error', this.#handler, true);
    this.#activationEvents = [];
    this.#activating = true;
    for (const failure of this.#early?.take() ?? []) {
      neverThrow(() => this.#report(failure));
    }
    // After the early replay: those carry their own (earlier) times, these are stamped now.
    this.#watchFonts();
    this.#activating = false;
  }

  protected override onDeactivate(): void {
    this.#env.removeEventListener('error', this.#handler, true);
    neverThrow(() => this.#env.fonts?.removeEventListener('loadingerror', this.#fontHandler));
    this.#seen.clear();
    this.#activationEvents = [];
  }

  #anyFaceLoading(): boolean {
    let loading = false;
    this.#env.fonts?.forEach?.((face) => {
      loading = loading || face.status === 'loading';
    });
    return loading;
  }

  /** Listen for `loadingerror`, and report faces that had already failed before the source started. */
  #watchFonts(): void {
    neverThrow(() => {
      const fonts = this.#env.fonts;
      if (fonts === undefined) {
        return;
      }
      fonts.addEventListener('loadingerror', this.#fontHandler);
      const failed: FontFaceLike[] = [];
      fonts.forEach?.((face) => {
        if (face.status === 'error') {
          failed.push(face);
        }
      });
      this.#reportFaces(failed, undefined);
    });
  }

  #faceIdOf(face: FontFaceLike): number {
    let id = this.#faceIds.get(face);
    if (id === undefined) {
      this.#faceCounter += 1;
      id = this.#faceCounter;
      this.#faceIds.set(face, id);
    }
    return id;
  }

  #reportFaces(faces: FontFaceLike[], claimed: ReadonlySet<string> | undefined): void {
    const fresh = faces.filter(
      (f) => typeof f === 'object' && f !== null && !this.#reportedFaces.has(f),
    );
    for (const failure of describeFontFailures(
      fresh,
      this.#env.performance,
      this.#now,
      claimed,
      faces.length,
      (face) => this.#faceIdOf(face),
    )) {
      neverThrow(() => this.#report(failure));
    }
    // Every failed font entry seen now is spoken for: an entry left over from an ambiguous or pre-start failure must not be
    // credited to a LATER face.
    for (const e of fresh.length === 0 ? [] : failedFontEntries(this.#env.performance)) {
      this.#claimedFonts.add(e.name);
    }
    for (const f of fresh) {
      this.#reportedFaces.add(f);
    }
  }

  #report({ kind, url, key, at: now, status, media, font }: ResourceFailure): void {
    const last = this.#seen.get(key);
    if (last !== undefined && now - last < RESOURCE_ERROR_THROTTLE_MS) {
      return;
    }
    this.#seen.delete(key); // re-insert at the end: insertion order is the eviction order
    this.#seen.set(key, now);
    if (this.#seen.size > RESOURCE_ERROR_MAX_URLS) {
      this.#seen.delete(this.#seen.keys().next().value as string);
    }

    const id = nextCarrierId('r', this.#carrier);
    const base: NetworkEvent = {
      timestamp: now,
      id,
      sequence: id,
      mechanism: 'fetch',
      url,
      method: 'GET',
      type: 'before',
    };
    this.emit('before', base);
    const failed: NetworkEvent = {
      ...base,
      type: 'error',
      ...(status !== undefined ? { status } : {}),
      customError: `${kind} load failed`,
      ...(media !== undefined || font !== undefined ? { custom: { error: media ?? font } } : {}),
    };
    if (this.#activating) this.#activationEvents.push(failed);
    this.emit('error', failed);
  }
}

export function createResourceErrorSource(
  env: ResourceErrorEnv,
  options: ResourceErrorSourceOptions = {},
): Interceptor<Record<NetworkStage, NetworkEvent>> & {
  activationReplay(): readonly NetworkEvent[];
} {
  return new ResourceErrorSource(env, options);
}

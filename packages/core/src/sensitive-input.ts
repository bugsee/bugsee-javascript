import { ObjectFreeze, ObjectGetOwnPropertyDescriptor } from '@bugsee/util';
// THE single definition of "a form field whose CONTENT is secret".
//
// It used to exist twice — `@bugsee/replay`'s masking floor and `@bugsee/webview`'s obscuring source —
// and the second copy had measurably DRIFTED behind the first (no ` i` flag on the card matcher, so an
// `autocomplete="CC-NUMBER"` field was legible in the native frames; `one-time-code`, `type=tel`,
// `autocomplete*="password"` and rrweb's stamp absent outright). A third copy was about to be born for
// the input stream, which is what forced the hoist: this module is the ONE place the definition lives,
// and every masking/redaction consumer derives its own selector form from it.
//
// It lives in `@bugsee/core` because core is the only package all of `replay` / `browser` / `webview` /
// `capture` already depend on. A static `import` from `@bugsee/replay` was not an option: `@bugsee/browser`
// deliberately lazy-`import()`s replay so rrweb stays out of the errors-only bundle, and an eager import
// of a replay module for six selector strings would have pulled that chunk back in.
//
// These are STRINGS, not DOM calls, so the module stays runtime-portable (core imports no DOM lib).

/**
 * rrweb's own memory of a field whose `type` was flipped away from `password`. Named once: the matcher below is built from
 * it and `@bugsee/replay` stamps it itself, for every sensitive type, before the snapshots it starts (rrweb stamps `password` only).
 */
export const PASSWORD_STAMP_ATTRIBUTE = 'data-rr-is-password';

/**
 * The matchers, ATTRIBUTE-ONLY (no element name) so each consumer can shape them:
 * `@bugsee/replay` uses them bare (its masking walks any node), `@bugsee/webview`'s obscuring source
 * prefixes `input`, and the input source matches them against an event target.
 *
 * `type` values are ASCII case-insensitive per HTML, so the flag there is belt-and-braces; `autocomplete`
 * values are NOT, which is why every autocomplete matcher carries ` i`. `~=` is the token-list operator —
 * `autocomplete` is a LIST, so `webauthn one-time-code` (spec-valid, and the documented pairing for
 * WebAuthn-assisted OTP autofill) must match; `=` did not. `[data-rr-is-password]` is rrweb's own memory
 * of a field whose `type` was flipped away from `password` by a show-password toggle.
 */

export const SENSITIVE_INPUT_MATCHERS: readonly string[] = ObjectFreeze([
  '[type="password" i]',
  '[type="tel" i]',
  // CSRF / anti-forgery tokens and server state: never shown to the user, so nothing is lost by withholding
  // them, and an explicit un-mark (a stray copied `.bugsee-unmask`) must not expose a session-bound secret.
  '[type="hidden" i]',
  '[autocomplete*="password" i]',
  '[autocomplete*="cc-" i]',
  '[autocomplete~="one-time-code" i]',
  `[${PASSWORD_STAMP_ATTRIBUTE}]`,
]);

/** The matchers as one positive selector (the form `Element.matches` / `querySelectorAll` want). */
export const SENSITIVE_INPUT_SELECTOR: string = SENSITIVE_INPUT_MATCHERS.join(',');

/**
 * The `type` values that make a field secret, DERIVED from the matcher list above rather than restated.
 * They back a structural check that needs no `matches` — see `isSensitiveInput`.
 */
const SENSITIVE_TYPES: ReadonlySet<string> = new Set(
  SENSITIVE_INPUT_MATCHERS.flatMap((m) => {
    const parsed = /^\[type="([^"]+)" i\]$/.exec(m);
    return parsed === null ? [] : [(parsed[1] as string).toLowerCase()];
  }),
);

/**
 * Is this a `type` ATTRIBUTE VALUE that makes a field secret? Same derived set as {@link isSensitiveInput}'s
 * structural check, exposed for a consumer that only has an OLD value (a MutationObserver record's `oldValue`)
 * of an element that no longer matches — the show-password toggle flips `type` away from `password`.
 * Non-strings (a missing attribute is `null`) are not sensitive.
 */
export function isSensitiveInputType(value: unknown): boolean {
  return typeof value === 'string' && SENSITIVE_TYPES.has(value.toLowerCase());
}

/** The surface we duck-type — core carries no DOM lib, so the DOM is never named here. */
interface MatchableNode {
  matches?: (selector: string) => boolean;
  type?: unknown;
}

/**
 * The show-password LATCH — the ONE place that remembers a field was secret once.
 *
 * Every consumer asks "is this element secret?" of its LIVE attributes, and a "show password" toggle flips
 * `type` from `password` to `text`, so the live answer turns `false` while the plaintext is on screen. An
 * element that was sensitive once therefore STAYS sensitive until `.bugsee-show` is set on it. The set is
 * shared by `@bugsee/webview` (area + keyboard hide), `@bugsee/browser` (input stream, UI breadcrumbs, every
 * `describeTarget` caller) and `@bugsee/replay` (stamp), so the three agree on a field they each observe being revealed. Replay both WRITES the latch as the stamp (below), for the flips it sees while recording, and READS the set (`wasLatchedSensitiveInput`, ignoring the opt-out: replay has none) when it starts, so a field latched only by the browser or WebView sources is stamped before the first snapshot.
 * Per realm (module instance); a WeakSet pins nothing and identity survives a detach / re-insert.
 *
 * Replay writes the latch as the `[data-rr-is-password]` stamp, which is itself a LIVE matcher. While a recording is
 * running it stamps every latched field it can reach (at each start and restart, and for what it observes), `.bugsee-show`
 * ones included (replay has no input opt-out), so a running replay cancels the browser sources' `.bugsee-show` release for
 * those fields: fail closed (`.bugsee-show` releases a latched field only where nothing stamped it).
 */
const latched = new WeakSet<object>();

/**
 * A latch that LAPSES: the inputs a swap hands a lost secret's latch to by POSITION alone (#803) may be a login form's successor and
 * not the revealed field at all, so that latch holds only while its predicate says the field may still be the secret. Absent = the
 * latch is permanent (it was a real flip, a live secret, or a match by the field's own keys or value). Per node, weak.
 */
const leases = new WeakMap<object, () => boolean>();

/** Is the node latched right now? A lapsed lease releases it first (the predicate is the caller's; a throw keeps it: fail closed). */
function holds(node: unknown): boolean {
  if (!latched.has(node as object)) return false;
  const lease = leases.get(node as object);
  if (lease === undefined) return true;
  let live: boolean;
  try {
    live = lease();
  } catch {
    live = true;
  }
  if (!live) {
    latched.delete(node as object); // (a stale lease is harmless: `latchSensitiveInputWhile` replaces it, `latchSensitiveInput` removes it)
  }
  return live;
}

/** The only opt-out of the latch: an element carrying it is released (and re-secured if the mark is removed). */
const LATCH_OPT_OUT_SELECTOR = '.bugsee-show';

const isObjectLike = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

/** Has a node other than an input ever been latched (a wrapper the swap latch could not open)? Until then no ancestor can be latched, and `isInsideLatchedSensitiveInput` does not climb. */
let wrapperLatched = false;

/** A latch on a node other than an input names a WRAPPER: what is inside it has to be asked about through it (`wrapperLatched`). */
function noteLatched(node: object): void {
  try {
    if ((node as { localName?: unknown }).localName !== 'input') wrapperLatched = true;
  } catch {
    wrapperLatched = true; // unreadable: it may be one
  }
}

/** Remember `node` as a field that was secret. Anything that is not an object is ignored. */
export function latchSensitiveInput(node: unknown): void {
  if (isObjectLike(node)) {
    noteLatched(node);
    latched.add(node);
    leases.delete(node); // a permanent latch outranks a lease
  }
}

/** Is the node latched only under a lease (not for good)? A consumer that hands a latch on must still look at such a node. */
export function isLatchLeased(node: unknown): boolean {
  return latched.has(node as object) && leases.has(node as object);
}

/**
 * Latch `node` only while `stillSecret()` holds (see `leases`). A node already latched for good stays so; one under a lease takes
 * the newer predicate. Anything that is not an object is ignored.
 */
export function latchSensitiveInputWhile(node: unknown, stillSecret: () => boolean): void {
  if (!isObjectLike(node)) return;
  if (latched.has(node) && !leases.has(node)) return;
  noteLatched(node);
  latched.add(node);
  leases.set(node, stillSecret);
}

/** Has `node` been latched (and not since opted out with `.bugsee-show`)? FAIL-CLOSED: an unreadable node counts as latched. */
export function isLatchedSensitiveInput(node: unknown): boolean {
  // `WeakSet#has` is `false` for a primitive, so no object-ness check is needed to read.
  if (!holds(node)) return false;
  const matches = (node as MatchableNode).matches;
  if (typeof matches !== 'function') return true;
  try {
    return !matches.call(node, LATCH_OPT_OUT_SELECTOR);
  } catch {
    return true;
  }
}

/** Is `node` latched (a lapsed lease aside), WITHOUT the `.bugsee-show` opt-out (replay has no input opt-out: fail closed)? */
export function wasLatchedSensitiveInput(node: unknown): boolean {
  return holds(node);
}

/** How many ancestors `isInsideLatchedSensitiveInput` climbs: far past any real tree (a parser stops near 512), so a cyclic chain of a hostile object ends. */
const MAX_LATCH_ANCESTORS = 10_000;

/** The platform's own `parentNode` / shadow-root `host` getters, bound at load: a form's field named `parentNode` shadows the property, and a page can redefine it. Undefined without a DOM: the property is read then. */
const getterOf = (ctor: string, name: string): ((this: unknown) => unknown) | undefined => {
  try {
    const proto = (globalThis as unknown as Record<string, { prototype?: object } | undefined>)[
      ctor
    ]?.prototype;
    return proto === undefined
      ? undefined
      : (ObjectGetOwnPropertyDescriptor(proto, name)?.get as (() => unknown) | undefined);
  } catch {
    return undefined;
  }
};
const nativeParentNode = getterOf('Node', 'parentNode');
const nativeHost = getterOf('ShadowRoot', 'host');

/** One step up: the parent, else (a shadow root has none) its host. */
const stepUp = (at: object): unknown => {
  // a getter of the wrong kind of node throws (a fake, another kind of node): the property is read then
  let parent: unknown;
  try {
    parent = nativeParentNode === undefined ? undefined : nativeParentNode.call(at);
  } catch {
    parent = undefined;
  }
  parent = parent ?? (at as { parentNode?: unknown }).parentNode;
  if (parent !== undefined && parent !== null) return parent;
  let host: unknown;
  try {
    host = nativeHost === undefined ? undefined : nativeHost.call(at);
  } catch {
    host = undefined;
  }
  return host ?? (at as { host?: unknown }).host;
};

/**
 * Is `node` latched, or inside a node that is (`isLatchedSensitiveInput`, so with its `.bugsee-show` opt-out and a lapsed lease)?
 * The latch names a wrapper ALONE when the wrapper that replaced a secret field cannot be read, so the inputs inside it are never
 * named: a consumer that asks per input (the WebView's secure areas) asks this instead. Climbs the parent, and out of a shadow root
 * through its host. FAIL CLOSED: a node that cannot be walked, and a chain longer than the bound (a cycle), count as latched.
 */
export function isInsideLatchedSensitiveInput(node: unknown): boolean {
  if (!wrapperLatched) return isLatchedSensitiveInput(node); // the common page: no climb at all
  try {
    let at: unknown = node;
    for (let depth = 0; isObjectLike(at); depth += 1) {
      if (depth >= MAX_LATCH_ANCESTORS) return true;
      if (isLatchedSensitiveInput(at)) return true;
      at = stepUp(at);
    }
    return false;
  } catch {
    return true;
  }
}

/** The part of a `MutationRecord` the latch reads (core has no DOM lib). */
export interface TypeFlipRecord {
  attributeName?: string | null;
  oldValue?: string | null;
  target?: unknown;
}

/**
 * A `type` attribute mutation record: if the field WAS of a sensitive `type` before it, latch its target — the
 * show-password toggle caught from a record, for a flip no one asked about between two reads. Returns whether
 * it latched.
 */
export function latchSensitiveTypeFlip(record: TypeFlipRecord): boolean {
  if (
    record.attributeName !== 'type' ||
    !isObjectLike(record.target) ||
    !isSensitiveInputType(record.oldValue)
  ) {
    return false;
  }
  latchSensitiveInput(record.target); // a real flip away from a secret type: permanent
  return true;
}

/**
 * Does this node hold secret content RIGHT NOW (live attributes only)? Pure: {@link isSensitiveInput} latches a
 * node this reports as sensitive.
 */
function isLiveSensitive(el: MatchableNode): boolean {
  // Structural first: it needs nothing but the property, so a `type="password"` field stays protected on
  // a DOM whose `matches` is missing, proxied or stubbed out. Selector matching alone was one absent
  // method away from reporting a password box as an ordinary input.
  if (isSensitiveInputType(el.type)) return true;
  if (typeof el.matches !== 'function') return false;
  try {
    return el.matches(SENSITIVE_INPUT_SELECTOR);
  } catch {
    return true;
  }
}

/**
 * Does this node hold secret content?
 *
 * FAIL-CLOSED: if `matches` throws (an exotic/instrumented DOM, a host object), the honest answer is
 * "assume it does". The alternative — reporting "not sensitive" when we could not look — would let a
 * password field's keystrokes into the report on exactly the hosts we understand least.
 *
 * A node with no `matches` and no sensitive `type` is a different case: nothing identifies it as a field
 * holding secrets (a text node, `null`, a plain object), so there is nothing to withhold.
 *
 * LATCHED: a node that is sensitive now is remembered, and one that WAS sensitive stays so after a
 * show-password toggle (see the latch above) until `.bugsee-show` is set on it.
 */
export function isSensitiveInput(node: unknown): boolean {
  if (node == null) return false;
  if (isLiveSensitive(node as MatchableNode)) {
    latchSensitiveInput(node);
    return true;
  }
  return isLatchedSensitiveInput(node);
}

/**
 * The Bugsee-namespaced opt-in markers an app puts on an element it wants masked (`MASK`) or blocked
 * (`BLOCK`) in the recording. ONE definition: replay masks with them, and anything else that reports
 * identifying data about an element (the LCP image URL) derives from them, so the two cannot drift apart.
 * (`RRWEB_MARKER_SELECTOR` below mirrors rrweb's own defaults that replay's recorder relies on
 * (`rr-block` in recorder.ts, rrweb's implicit `rr-mask`); it is NOT consumed by replay, so keep them in step.)
 */
export const BUGSEE_MASK_SELECTOR = '.bugsee-mask,[data-bugsee-mask]';
export const BUGSEE_BLOCK_SELECTOR = '.bugsee-block,[data-bugsee-block]';
/** rrweb's own default block / mask-text classes, which replay also honours (additive to the Bugsee markers). */
export const RRWEB_MARKER_SELECTOR = '.rr-block,.rr-mask';

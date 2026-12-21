// @bugsee/replay — the fail-closed masking config. Maps Bugsee's
// privacy-first ReplayOptions onto rrweb's `record()` masking/blocking surface. Privacy is THE risk surface,
// so this is a pure, exhaustively-tested function.
//
// Defaults (all opt-OUT, never opt-in): mask ALL text, mask ALL inputs, block ALL media. Sensitive inputs
// (password / tel / credit-card / one-time-code) are ALWAYS masked — a hard floor that no option and no DOM
// marking can lift. Iframes are blocked: a placeholder, and the recorder never enters their document (the fork's
// blocked-iframe fix; `iframe-guard.ts` removes anything of a blocked iframe that still reaches `emit`). Bugsee-namespaced DOM
// conventions (`.bugsee-mask`/`[data-bugsee-mask]`, `.bugsee-block`, `.bugsee-ignore`) are additive to
// rrweb's `rr-*` defaults.
//
// Three behaviours were rewritten because they made "fail-closed" untrue in practice:
//
//  1. THE SENSITIVE FLOOR IS ENFORCED IN THE SELECTOR, not in `maskInputOptions`. rrweb resolves an input's
//     value as `unmaskInputSelector.matches(el) ? raw : maskInputValue(…)` — the un-mask check comes FIRST
//     and short-circuits the entire masking call, so `maskInputOptions:{password:true}` is simply never
//     consulted for an un-masked element. Reusing the TEXT un-mask selector for inputs therefore voided the
//     documented "passwords are always masked" guarantee outright. The un-mask selector now carries a
//     `:not(…)` guard per sensitive input, so a sensitive input can never match it, and the caller's text
//     selector no longer feeds the input path at all.
//  2. ATTRIBUTES ARE AN ALLOWLIST. A denylist over an open namespace is fail-OPEN by construction: every
//     `data-*` attribute, `<meta content>` and any custom attribute shipped in the clear at DEFAULTS. Only
//     rendering-critical attributes now pass through; everything else is masked.
//  3. A MALFORMED CALLER SELECTOR CANNOT DISABLE PRIVACY. Selectors are comma-joined into ONE string, so a
//     single bad fragment made `matches()` throw for EVERY element — and rrweb's bare `catch {}` answers
//     "not blocked", silently disabling blocking page-wide. Each caller fragment is now validated; an
//     invalid one is dropped, reported, and — where dropping would itself weaken privacy — escalated to the
//     strictest setting.
//
// NOTE: upstream rrweb 2.1 has no `maskAllText` boolean (we emulate it with `maskTextSelector: '*'`) and no
// `unmask`/`unblock` selectors — the Bugsee rrweb fork adds attribute
// masking + sensitive-input hardening + opt-out selectors; this config stays fail-closed on upstream in the
// meantime.
import {
  BUGSEE_BLOCK_SELECTOR,
  BUGSEE_MASK_SELECTOR,
  SENSITIVE_INPUT_MATCHERS as CORE_SENSITIVE_INPUT_MATCHERS,
  SENSITIVE_INPUT_SELECTOR as CORE_SENSITIVE_INPUT_SELECTOR,
} from '@bugsee/core';
import type { recordOptions } from '@bugsee/rrweb';
import { JSONStringify } from '@bugsee/util';

/** Media/embedded elements blocked (rendered as same-size placeholders, contents not recorded) when
 * `blockAllMedia`. Inline `<svg>` is deliberately NOT here: it is vector DOM (icons, charts), and blocking it
 * replayed every one as an empty box. Its raster-bearing children `<image>` and `<feImage>` ARE blocked (rrweb tests the selector per
 * element), and its `<text>` follows the normal text-masking rules. Includes `iframe`: a blocked iframe is a placeholder and its document is never recorded
 * (same-origin or not; see `iframe-guard.ts`). `.bugsee-show` on an iframe opts it back in, and its content is then
 * recorded under the normal masking rules. */
export const MEDIA_SELECTOR =
  'img,image,feImage,video,audio,object,picture,embed,map,source,iframe';

/** `<canvas>` elements — blocked (placeholder, contents not recorded) when `blockAllCanvas` (except opted-in ones,
 *  see `blockAllCanvasSelector`), so canvas recording then captures ONLY canvases explicitly opted in via
 *  `.bugsee-show`/`[data-bugsee-show]`. */
export const CANVAS_SELECTOR = 'canvas';

/**
 * The `blockAllCanvas` block selector: every `<canvas>` EXCEPT the opted-in ones (`.bugsee-show`,
 * `[data-bugsee-show]`, and the caller's `unblockSelector`).
 *
 * The exception has to be spelled in the block selector itself. rrweb's canvas observers decide whether to
 * record a canvas with `isBlocked(el, blockClass, blockSelector, true)`, which never sees the
 * `unblockSelector`, so a bare `canvas` there blocked an opted-in `.bugsee-show` canvas too: it was
 * serialized normally yet never produced a frame (#352). Element-only, like `unblockSelector` itself.
 *
 * The built-in marks are CHAINED `:not()`s, not one selector list, so browsers without selector-list `:not()`
 * (Chromium < 88, Firefox < 84) keep them. A caller selector can be valid alone yet invalid inside `:not()`
 * (a pseudo-element such as `div::before`, or an unclosed bracket the browser would auto-close over the
 * fragments joined after this one); it is then dropped and reported, and the built-in marks stay.
 *
 * INVARIANT: every caller-derived fragment is the LAST part of its joined selector (see `resolve…` below), so
 * it can only swallow what follows it, and the canvas fragment is the one thing that is followed by something.
 * Only if even those cannot be parsed does it fall back to the bare, fail-closed `canvas`.
 */
function blockAllCanvasSelector(
  callerUnblock: string | undefined,
  onError: ((error: unknown) => void) | undefined,
): string {
  const builtIn = `${CANVAS_SELECTOR}:not(.bugsee-show):not([data-bugsee-show])`;
  if (callerUnblock === undefined) {
    return isValidSelector(builtIn, true) ? builtIn : CANVAS_SELECTOR;
  }
  const withCaller = `${builtIn}:not(${callerUnblock})`;
  if (isValidSelector(withCaller, true)) {
    return withCaller;
  }
  onError?.(
    new Error(
      `Bugsee replay: \`unblockSelector\` ${JSONStringify(callerUnblock)} cannot be used to opt a canvas ` +
        'back in under `blockAllCanvas` (it is not valid inside `:not()`); only `.bugsee-show` / ' +
        '`[data-bugsee-show]` opt a canvas in.',
    ),
  );
  return isValidSelector(builtIn, true) ? builtIn : CANVAS_SELECTOR;
}

/** Bugsee-namespaced opt-in selectors, additive to rrweb's `rr-*` class defaults. */
const BUGSEE_MASK = BUGSEE_MASK_SELECTOR;
const BUGSEE_BLOCK = BUGSEE_BLOCK_SELECTOR;
const BUGSEE_IGNORE = '.bugsee-ignore,[data-bugsee-ignore]';

/**
 * A `<textarea>`'s CHILD text is its server-rendered default. rrweb serializes it only when it records no
 * `value` for the field, i.e. when the live value is EMPTY (a cleared field), so what it would replay is
 * never what the page shows: a stale default that may be a secret. The vendored recorder drops a cleared
 * field's stale `value` attribute (P5a), which also stopped that attribute from suppressing the children
 * of a `<textarea value="…">`. Masking this text unconditionally closes both, whatever `maskAllText` says.
 */
const TEXTAREA_DEFAULT_TEXT = 'textarea';

/**
 * MARK SCOPING — not uniform, and worth knowing before marking a container.
 *
 * Measured against the real rrweb fork, 4 of 6 consumers walk the subtree and 2 test the element
 * alone, because rrweb decides which API each selector goes through:
 *
 *   .bugsee-mask   → maskTextSelector      SUBTREE
 *   .bugsee-mask   → maskAttributeFn       SUBTREE  (this file; it was element-only until a later fix)
 *   .bugsee-block  → blockSelector         SUBTREE
 *   .bugsee-unmask → unmaskTextSelector    SUBTREE
 *   .bugsee-unmask → unmaskInputSelector   ELEMENT ONLY  ← rrweb uses matches()
 *   .bugsee-show   → unblockSelector       ELEMENT ONLY  ← rrweb uses matches()
 *
 * So `.bugsee-block` on a wrapper blocks everything inside it, but `.bugsee-show` on that same wrapper
 * un-blocks only the wrapper — the `blockAllCanvas` opt-in has to go on the `<canvas>` itself. Both
 * element-only cases live in the fork's `matches()` calls, so they cannot be fixed from here; recording
 * them beats leaving the next reader to discover the asymmetry from behaviour.
 */

/** Bugsee-namespaced opt-OUT selectors: un-mask text, un-block media. */
const BUGSEE_UNMASK = '.bugsee-unmask,[data-bugsee-unmask]';
const BUGSEE_SHOW = '.bugsee-show,[data-bugsee-show]';

/**
 * Inputs that are ALWAYS masked, whatever the options or the markup say.
 *
 * The list itself lives in `@bugsee/core` (`SENSITIVE_INPUT_MATCHERS`) because it is not replay's alone:
 * `@bugsee/webview`'s obscuring source paints over the same fields in native video frames, and the browser
 * input source withholds the keystrokes typed into them. It used to be copied per package, and the copies
 * measurably DRIFTED — one had lost the ` i` flag on the card matcher, so an `autocomplete="CC-NUMBER"`
 * field was legible. One definition, three consumers, no drift.
 *
 * Matched case-insensitively (` i`): `type` and `autocomplete` values are ASCII-case-insensitive in HTML, and
 * a `type="PASSWORD"` must not slip the floor. `autocomplete*="cc-"` covers the whole credit-card family
 * (`cc-number`, `cc-name`, `cc-csc`, …), which is broader than the eight literal tokens the rrweb fork's own
 * sensitive set carries.
 */
const SENSITIVE_INPUT_MATCHERS = CORE_SENSITIVE_INPUT_MATCHERS;

/** `:not(…)` chain excluding every sensitive input, appended to each un-mask fragment. Chained rather than
 *  `:not(a, b)` because the selector-list form of `:not()` is newer than the browsers we support. */
const SENSITIVE_INPUT_GUARD = SENSITIVE_INPUT_MATCHERS.map((m) => `:not(${m})`).join('');

/** File inputs are excluded from the input un-mask too, so the `file` floor in `maskInputOptions` holds against a
 *  `.bugsee-unmask` on the field (rrweb reads the un-mask selector first). Replay's own rule, not core's: a file name
 *  is no keystroke, so the input source and webview have nothing to withhold or paint over. */
const FILE_INPUT_GUARD = ':not(input[type="file" i])';

/** The same sensitive inputs as a positive selector, for the IGNORE set. Imported from `@bugsee/core`
 *  rather than re-derived here (`SENSITIVE_INPUT_MATCHERS.join(',')`) — that join is the exact rule
 *  this module's own header warns against restating: core already computes it once
 *  (`core/src/sensitive-input.ts`) and every consumer, this one included, should read that value, not
 *  recompute it. */
const SENSITIVE_INPUT_SELECTOR = CORE_SENSITIVE_INPUT_SELECTOR;

/**
 * The input un-mask selector: Bugsee's opt-out marks, each guarded so a sensitive input can never match.
 *
 * The caller's `unmaskTextSelector` is deliberately NOT joined in. It used to be, which meant (a)
 * `unmaskTextSelector: '*'` un-masked every password on the page, and (b) a developer could not un-mask an
 * input's LABEL text without also un-masking its VALUE — the two were the same knob.
 */
const BUGSEE_UNMASK_INPUT = BUGSEE_UNMASK.split(',')
  .map((fragment) => `${fragment}${SENSITIVE_INPUT_GUARD}${FILE_INPUT_GUARD}`)
  .join(',');

/**
 * Attributes whose values pass through UNMASKED because replay cannot render without them.
 *
 * This is an ALLOWLIST: anything absent is masked. The previous denylist covered eleven names, so every
 * `data-user-email`, `<meta content>` and bespoke attribute was serialized verbatim under default settings.
 */
const STRUCTURAL_ATTRIBUTES = new Set([
  // identity + presentation
  // UI STATE — these drive CSS/Tailwind variant selectors, so masking them breaks a default install of a
  // modern React app (Radix/shadcn `data-state|side|orientation`, next-themes `data-theme`, headless UI)
  // and the aria state selectors. They carry interface state, never user data.
  'data-state',
  'data-side',
  'data-orientation',
  'data-theme',
  'data-mode',
  'data-disabled',
  'data-highlighted',
  'data-headlessui-state',
  'aria-expanded',
  'aria-selected',
  'aria-checked',
  'aria-current',
  'aria-hidden',
  'aria-disabled',
  'aria-pressed',
  'aria-busy',
  'aria-live',
  'aria-haspopup',
  'aria-modal',
  'aria-orientation',
  'aria-controls',
  'aria-owns',
  'aria-labelledby',
  'aria-describedby',
  'aria-activedescendant',
  // `display`/`visibility` MUST pass through: masked to `****` they read as invalid → rendered as unset, so
  // SVG/HTML content the app deliberately HID became visible in the replay — a privacy failure produced by
  // a privacy fix.
  'display',
  'visibility',
  'pointer-events',
  'overflow',
  'paint-order',
  'xml:space',
  'textlength',
  'markerwidth',
  'markerheight',
  'refx',
  'refy',
  'orient',
  'markerunits',
  'filterunits',
  'primitiveunits',
  'maskunits',
  'maskcontentunits',
  'clippathunits',
  'stddeviation',
  'in',
  'in2',
  'result',
  'flood-color',
  'flood-opacity',
  'fx',
  'fy',
  'fr',
  'patterntransform',
  'class',
  'id',
  'style',
  'dir',
  'lang',
  'translate',
  'hidden',
  'tabindex',
  'role',
  'slot',
  'part',
  // links + embedded resources. The recorder hands them to this function already absolute (fork P19), so
  // they must pass, or replay requests `****` from the viewer's origin; their secrets are scrubbed AFTER the
  // recorder by `url-attributes.ts` (see the note on `maskAttribute`). `background` and `data` are URLs on
  // some elements only: see `URL_ATTRIBUTE_TAGS`.
  'href',
  'src',
  'srcset',
  'sizes',
  'media',
  'rel',
  'target',
  'type',
  'crossorigin',
  'referrerpolicy',
  'integrity',
  'loading',
  'decoding',
  'as',
  'poster',
  'preload',
  'download',
  'ping',
  'usemap',
  'ismap',
  'shape',
  'coords',
  'charset',
  'http-equiv',
  'property',
  'sandbox',
  'allow',
  'allowfullscreen',
  'frameborder',
  'scrolling',
  'marginwidth',
  'marginheight',
  'async',
  'defer',
  'nomodule',
  // layout + tables
  'width',
  'height',
  'align',
  'valign',
  'colspan',
  'rowspan',
  'span',
  'scope',
  'headers',
  'start',
  'reversed',
  'cellpadding',
  'cellspacing',
  'border',
  'bgcolor',
  'color',
  'face',
  // form CONTROL STATE — names and flags, never user-entered values (`value` is NOT here)
  'name',
  'for',
  'form',
  'method',
  'action',
  'enctype',
  'novalidate',
  'accept',
  'accept-charset',
  'disabled',
  'checked',
  'selected',
  'readonly',
  'multiple',
  'required',
  'step',
  'min',
  'max',
  'maxlength',
  'minlength',
  'size',
  'cols',
  'rows',
  'wrap',
  'autofocus',
  'inputmode',
  'enterkeyhint',
  // media playback flags
  'controls',
  'autoplay',
  'loop',
  'muted',
  'playsinline',
  // SVG geometry + paint — masking any of these silently destroys every icon on the page
  'd',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'stroke-miterlimit',
  'opacity',
  'transform',
  'viewbox',
  'preserveaspectratio',
  'xmlns',
  'xmlns:xlink',
  'xlink:href',
  'version',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'points',
  'pathlength',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientunits',
  'gradienttransform',
  'patternunits',
  'patterncontentunits',
  'spreadmethod',
  'clip-path',
  'clip-rule',
  'mask',
  'filter',
  'marker-start',
  'marker-mid',
  'marker-end',
  'vector-effect',
  'shape-rendering',
  'text-anchor',
  'dominant-baseline',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'letter-spacing',
]);

/** Attribute-name prefixes that pass through: Bugsee's own masking marks (they DRIVE masking, so masking
 *  them would disable it) and rrweb's internal bookkeeping. */
const STRUCTURAL_PREFIXES = ['data-bugsee-', 'data-rr', 'rr_', '_'];

/**
 * Attributes that are a URL on the listed elements only, and pass through there: the recorder makes exactly these
 * absolute (`background` on `table`/`td`/`th`, `data` on `object`), and `url-attributes.ts` scrubs them. On any other
 * element they are an ordinary attribute that may carry user data (`<x-card data="…">`), and are masked.
 */
const URL_ATTRIBUTE_TAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['background', new Set(['table', 'td', 'th'])],
  ['data', new Set(['object'])],
]);

/** Whether `name` passes through unmasked on `element` (the allowlist). An unreadable element fails closed. */
function isStructuralAttribute(name: string, element: unknown): boolean {
  if (STRUCTURAL_ATTRIBUTES.has(name) || STRUCTURAL_PREFIXES.some((p) => name.startsWith(p))) {
    return true;
  }
  const tags = URL_ATTRIBUTE_TAGS.get(name);
  if (tags === undefined) {
    return false;
  }
  try {
    const tagName = (element as { tagName?: unknown } | null | undefined)?.tagName;
    return typeof tagName === 'string' && tags.has(tagName.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Fail-closed attribute masker: passes rendering-critical attributes through and masks every other value,
 * preserving its length so layout is unaffected.
 *
 * URL attributes reach here too (fork P19), already absolute: `href`/`src`/`srcset`/`xlink:href`/`style`, `background`
 * on a table cell, `data` on an `<object>`. They pass through, since replay needs the URL, and are scrubbed AFTER the
 * recorder instead, event by event, by `url-attributes.ts` with the shared URL sanitizer (`code`/`key`/tokens/userinfo/
 * nested URLs). What that pass does not cover is listed there; a signed or keyed resource is replayed with its secret
 * replaced, so it may render broken. A path segment carrying an email is still not redacted (only keys are).
 */
function maskAttribute(key: string, value: string, element?: unknown): string {
  if (typeof value !== 'string') {
    return value; // rrweb hands booleans/numbers for some properties — never call String methods on them
  }
  if (isStructuralAttribute(key.toLowerCase(), element)) {
    return value;
  }
  return '*'.repeat(value.length);
}

/**
 * Mask attributes on elements under an explicit Bugsee mask mark (used when `maskAllText` is off).
 *
 * `closest()`, not `matches()`. The mark is documented and used as a SUBTREE instruction — marking a
 * container is how anyone would wrap a form — but `matches()` tests the marked element alone, so
 * `<div class="bugsee-mask"><input data-ssn="…"></div>` masked nothing. Every text-side selector rrweb
 * consumes is subtree-scoped; this one silently was not.
 */
function maskMarkedAttribute(key: string, value: string, element: unknown): string {
  const el = element as
    | { closest?: (selector: string) => { matches?: (selector: string) => boolean } | null }
    | null
    | undefined;
  // An attribute that passes through anyway needs no walk: since P19 every `href`/`src`/`style` reaches here too.
  if (typeof value === 'string' && isStructuralAttribute(key.toLowerCase(), element)) {
    return value;
  }
  try {
    // ONE ancestor walk, not three. `closest` is called per ATTRIBUTE, so an element with five attributes
    // paid five walks — and the naive form asked for the mask, then the unmask, then both, tripling it
    // again. Measured in real Chromium at 10,000 attribute calls: 2.1 ms at depth 10, 17 ms at 100, 77 ms
    // at 500. Asking once for the NEAREST of either mark and testing what came back is the same answer.
    const nearest = el?.closest?.(`${BUGSEE_MASK},${BUGSEE_UNMASK}`);
    if (nearest == null) {
      return value; // under neither mark
    }
    // Nearest wins, matching how text resolves `.bugsee-unmask` against `.bugsee-mask`.
    return nearest.matches?.(BUGSEE_UNMASK) === true ? value : maskAttribute(key, value, element);
  } catch {
    return maskAttribute(key, value, element); // unreadable element → mask (fail closed)
  }
}

/** The privacy-relevant ReplayOptions (a subset of the public replay options). */
export interface ReplayMaskingOptions {
  /** Mask every text node. Default `true` (fail-closed). When `false`, only Bugsee-marked text is masked. */
  maskAllText?: boolean;
  /** Mask every input value. Default `true`. (Sensitive inputs are masked regardless.) */
  maskAllInputs?: boolean;
  /** Block all media/iframes (placeholders). Default `true`. */
  blockAllMedia?: boolean;
  /** Block all `<canvas>` — record ONLY canvases opted in via `.bugsee-show`. Default `false` (the canvas
   *  add-on being opt-in is the primary gate; this is the extra-strict opt-in-per-canvas mode). */
  blockAllCanvas?: boolean;
  /** Additional CSS selector whose text to mask. */
  maskTextSelector?: string;
  /** Additional CSS selector whose TEXT to UN-mask (opt back in), additive to `.bugsee-unmask`. Does not
   *  un-mask input VALUES — those follow the sensitive floor and Bugsee's own opt-out marks only. */
  unmaskTextSelector?: string;
  /** Additional CSS selector to UN-block (opt media back in), additive to `.bugsee-show`. */
  unblockSelector?: string;
  /** Additional CSS selector to block. */
  blockSelector?: string;
  /** Additional CSS selector whose input events to ignore. */
  ignoreSelector?: string;
}

/** Side channel for reporting a configuration problem that would otherwise be silent. */
export interface ReplayMaskingContext {
  onError?: (error: unknown) => void;
}

/** The rrweb `record()` masking/blocking fields we resolve. Selectors are always populated (fail-closed). */
export type ResolvedReplayMasking = Pick<
  recordOptions<unknown>,
  'maskAllInputs' | 'maskAttributeFn' | 'maskAllText'
> & {
  // The vendored recorder also understands `hidden` (Bugsee port P5b) and `file` (P18), which upstream's typings omit.
  maskInputOptions: NonNullable<recordOptions<unknown>['maskInputOptions']> & {
    hidden?: boolean;
    file?: boolean;
  };
  maskTextSelector: string;
  unmaskTextSelector: string;
  unmaskInputSelector: string;
  unblockSelector: string;
  blockSelector: string;
  ignoreSelector: string;
};

/** Join non-empty selector fragments with `,` (no dangling/empty commas). */
function joinSelectors(...parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => p !== undefined && p !== '').join(',');
}

/** Read an OWN property. `options.x ?? default` walks the prototype chain, so a page-wide
 *  `Object.prototype.maskAllText = false` gadget silently downgraded every default to fail-open. */
function readOwn(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

/** A boolean option, or the fail-closed default. A non-boolean is NOT coerced: `maskAllText: 0` used to
 *  reach rrweb as `0`, which it reads as "off". */
function readBoolean(source: object, key: string, fallback: boolean): boolean {
  const value = readOwn(source, key);
  return typeof value === 'boolean' ? value : fallback;
}

/** Class of the throwaway element `isValidSelector` probes with when asked for self-containment. */
const SELECTOR_PROBE_CLASS = '__bugsee_selector_probe';

/** Whether the DOM can parse `selector`; with `selfContained`, also that nothing appended after it can be
 *  absorbed into it (see below). Without a DOM nothing can be validated — and rrweb cannot run
 *  either — so the selector is passed through untouched. */
function isValidSelector(selector: string, selfContained = false): boolean {
  const doc = (globalThis as { document?: Document }).document;
  /* v8 ignore next 3 -- unreachable: `registerReplay` self-skips before resolving any masking when there
     is no `document` (register.ts), so the DOM-less tests never reach here, and every other test in this
     package runs under jsdom. The justification before this one claimed "covered by a stubbed-global
     test"; no such test existed, and planting a throw in these lines left all 69 tests green. A coverage
     exclusion must state what is true. */
  if (doc === undefined) {
    return true;
  }
  try {
    // `matches()`, not `querySelector()` — that is the API rrweb consumes (`isBlocked`/`serializeElement`),
    // and its parser is not guaranteed identical. Measured divergence in jsdom: `div:has(:has(div))` passes
    // querySelector and THROWS in matches().
    const probe = doc.createElement('div');
    if (!selfContained) {
      probe.matches(selector);
      return true;
    }
    // Browsers auto-close an unclosed `(`, `[` or string at the END of a selector, so `.x:not(.y` parses alone
    // yet swallows whatever is joined after it (`.x:not(.y,.secret`). Only the canvas fragment is ever
    // followed by something (see `blockAllCanvasSelector`), and it starts with the `canvas` type selector,
    // so a swallow turns the trailing probe alternative into part of a `:not()` and the probe stops matching.
    // (This is NOT a general proof: an unclosed `:is(`/`:where(` is a forgiving list and still passes.)
    probe.className = SELECTOR_PROBE_CLASS;
    return probe.matches(`${selector},.${SELECTOR_PROBE_CLASS}`);
  } catch {
    return false;
  }
}

/** A caller selector, validated. An unparseable one is dropped and reported rather than concatenated into
 *  the joined string, where it would make `matches()` throw for every element on the page. */
function readSelector(
  source: object,
  key: string,
  onError: ((error: unknown) => void) | undefined,
): { value?: string; invalid: boolean } {
  const raw = readOwn(source, key);
  if (typeof raw !== 'string' || raw === '') {
    return { invalid: false };
  }
  if (isValidSelector(raw)) {
    return { value: raw, invalid: false };
  }
  onError?.(
    new Error(
      `Bugsee replay: ignoring invalid \`${key}\` CSS selector ${JSONStringify(raw)} — ` +
        'left in place it would disable masking or blocking for the whole page.',
    ),
  );
  return { invalid: true };
}

/** Resolve fail-closed rrweb masking options from Bugsee's ReplayOptions. Pure. */
export function resolveReplayMaskingOptions(
  options: ReplayMaskingOptions = {},
  context: ReplayMaskingContext = {},
): ResolvedReplayMasking {
  const source: object = options !== null && typeof options === 'object' ? options : {};
  const onError = context?.onError;

  const maskText = readSelector(source, 'maskTextSelector', onError);
  const unmaskText = readSelector(source, 'unmaskTextSelector', onError);
  const unblock = readSelector(source, 'unblockSelector', onError);
  const block = readSelector(source, 'blockSelector', onError);
  const ignore = readSelector(source, 'ignoreSelector', onError);

  // Dropping an invalid fragment is fail-closed for the opt-OUT selectors (less is un-masked/un-blocked),
  // but fail-OPEN for the opt-IN ones — the caller's masking intent would simply vanish. So an unparseable
  // mask/block/ignore selector escalates to the strictest setting instead.
  const maskAllText = readBoolean(source, 'maskAllText', true) || maskText.invalid;
  const maskAllInputs = readBoolean(source, 'maskAllInputs', true) || ignore.invalid;
  const blockAllMedia = readBoolean(source, 'blockAllMedia', true) || block.invalid;
  // Blocking PROTECTS: an invalid value (`'true'`, `1`, `null`) fails ON and is reported.
  const blockAllCanvasRaw = readOwn(source, 'blockAllCanvas');
  const blockAllCanvas = blockAllCanvasRaw === undefined ? false : blockAllCanvasRaw !== false;
  if (blockAllCanvasRaw !== undefined && typeof blockAllCanvasRaw !== 'boolean') {
    onError?.(
      new Error('Bugsee replay: `blockAllCanvas` must be a boolean; all canvas stays blocked.'),
    );
  }
  const unblockSelector = joinSelectors(BUGSEE_SHOW, unblock.value);

  return {
    maskAllInputs,
    // The floor rrweb applies when it DOES consult masking — the live input observer gates on this map
    // alone and never re-derives the sensitive rules, so every sensitive type has to be named here.
    // `hidden` carries CSRF / anti-forgery tokens and server state: invisible to the user, so replaying them
    // buys nothing and leaks a session-bound secret when an app opts out of `maskAllInputs`. It is also in
    // core's `SENSITIVE_INPUT_MATCHERS`, so the input un-mask guard excludes it (rrweb reads the un-mask
    // selector BEFORE this map, so the map alone did not hold against a `.bugsee-unmask` on the field).
    // `file` (fork P18): the chosen file's name (`C:\fakepath\<name>`), which can name a person or a document. A
    // Bugsee un-mask mark does not lift it (`FILE_INPUT_GUARD`).
    maskInputOptions: { password: true, tel: true, hidden: true, file: true },
    // When masking all text, also redact attribute values, which rrweb serializes separately from text
    // nodes. Consistent with text: skipped when maskAllText is off.
    // With maskAllText off, attribute masking still applies to elements the app EXPLICITLY marked — the
    // mark is an instruction, not a default, and ignoring it there leaked `data-ssn` on a `.bugsee-mask`
    // element. rrweb passes the element, so the narrower rule is expressible.
    maskAttributeFn: maskAllText ? maskAttribute : maskMarkedAttribute,
    // `maskAllText` masks every text node with a per-element opt-out (a nearer `.bugsee-unmask` wins).
    maskAllText,
    // Additive explicit mask marks (also mask when maskAllText is off).
    maskTextSelector: joinSelectors(BUGSEE_MASK, TEXTAREA_DEFAULT_TEXT, maskText.value),
    // Per-element opt-OUT: `.bugsee-unmask` un-masks text; `.bugsee-show` un-blocks media.
    unmaskTextSelector: joinSelectors(BUGSEE_UNMASK, unmaskText.value),
    // Inputs take Bugsee's marks ONLY, and only where the sensitive guard admits them.
    unmaskInputSelector: BUGSEE_UNMASK_INPUT,
    unblockSelector,
    blockSelector: joinSelectors(
      BUGSEE_BLOCK,
      blockAllMedia ? MEDIA_SELECTOR : undefined,
      blockAllCanvas ? blockAllCanvasSelector(unblock.value, onError) : undefined,
      block.value,
    ),
    // Sensitive inputs also have their input EVENTS ignored. `maskInputOptions` is keyed by input TYPE, so
    // it cannot name a field declared sensitive by `autocomplete` — with `maskAllInputs:false` the fork's
    // live observer therefore emitted raw `cc-number`, `one-time-code` and `current-password` values. Not
    // recording their events at all closes that, whatever the masking options say.
    ignoreSelector: joinSelectors(BUGSEE_IGNORE, SENSITIVE_INPUT_SELECTOR, ignore.value),
  };
}

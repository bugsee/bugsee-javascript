// rrweb's patches on methods and setters the APPLICATION calls (the vendored recorder, `vendor/rrweb-record/record.js`):
//  - `Element.attachShadow` (shadow DOM manager);
//  - `CSSStyleSheet.insertRule / deleteRule / replace / replaceSync`, `CSSGroupingRule.insertRule / deleteRule` (stylesheet observer);
//  - `CSSStyleDeclaration.setProperty / removeProperty` (style declaration observer);
//  - the `value` / `checked` / `selectedIndex` / `selected` setters of `<input>`, `<select>`, `<textarea>` and `<option>` (input
//    observer, `hookSetter`), and the document's own `adoptedStyleSheets` setter (adopted stylesheet observer).
// Each calls the native method (or setter) from one place, so what the native one throws for the application (a double
// `attachShadow`, `insertRule('}')`, a file input's `value = 'x'`, `document.adoptedStyleSheets = null`) is raised right there: a
// frame of the recorder, bundled with the application, would be the first user frame and the grouping location.
//
// rrweb holds each native in its own closure, so the patch cannot be run over a thrower (`markSdkWrapper`). Instead, once the
// recorder's patches are in place, each patched method is PROVOKED once with a call the native one refuses, so that nothing is
// emitted into the replay, and `markSdkPatch` registers the frames the refusal shows above it:
//  - on objects the recorder never records (a detached element, an unadopted constructed sheet, a computed style);
//  - or, where no such object refuses (`replace` / `replaceSync`, the setters), as an ILLEGAL INVOCATION: the patch is called on a
//    plain object, its own code finds nothing it records (rrweb's stylesheet lookup answers -1; the input hook's handler, which
//    `hookSetter` schedules BEFORE the native setter, returns at once for a target without a tag name), and the native method refuses
//    the receiver with a TypeError created at that call. Nothing is created in any document, so a strict Content-Security-Policy
//    sees nothing (an inline `<style>` would be a `style-src` violation).
//
// Not provoked (listed in docs/design/async-origin-capture.md §15): `customElements.define` (rrweb emits a replay event for every
// call, the refused one included), a shadow root's own `adoptedStyleSheets` setter (installed per shadow root the application
// creates), and the canvas / font patches (opt-in recording modes; their wrappers call the native method from one place in the
// same way).
import { markSdkPatch } from '@bugsee/core';

type Ctor = { prototype: object };

/** The realm surface the provokes use: the patched constructors, the document they come from and its `load` event. */
export interface PatchProbeGlobal {
  document?: Document;
  CSSStyleSheet?: { new (): CSSStyleSheet };
  getComputedStyle?: (element: Element) => CSSStyleDeclaration;
  HTMLInputElement?: Ctor;
  HTMLSelectElement?: Ctor;
  HTMLTextAreaElement?: Ctor;
  HTMLOptionElement?: Ctor;
  addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

/** A grouping rule (`@media`) of an unadopted constructed sheet. */
function groupingRule(g: PatchProbeGlobal): CSSGroupingRule {
  const sheet = new (g.CSSStyleSheet as { new (): CSSStyleSheet })();
  sheet.insertRule('@media all {}');
  return sheet.cssRules[0] as CSSGroupingRule;
}

const computedStyle = (g: PatchProbeGlobal): CSSStyleDeclaration =>
  (g.getComputedStyle as (element: Element) => CSSStyleDeclaration)(
    (g.document as Document).documentElement,
  );

const newSheet = (g: PatchProbeGlobal): CSSStyleSheet =>
  new (g.CSSStyleSheet as { new (): CSSStyleSheet })();

/** The patched method of a sheet, called on a plain object: rrweb's trap records nothing, the native method refuses the receiver. */
const illegalSheetCall =
  (method: 'replace' | 'replaceSync') =>
  (g: PatchProbeGlobal): unknown =>
    Reflect.apply(
      (g.CSSStyleSheet as unknown as { prototype: Record<string, (text: string) => unknown> })
        .prototype[method] as (text: string) => unknown,
      {},
      [''],
    );

/** The setter `holder` has for `property` (rrweb's hook once installed), called on a plain object: refused as an illegal invocation. */
const illegalSet = (holder: object | undefined, property: string): unknown => {
  if (holder === undefined) return undefined; // an engine without the element
  const set = Object.getOwnPropertyDescriptor(holder, property)?.set;
  return set === undefined ? undefined : Reflect.apply(set, {}, ['']);
};

const prototypeOf = (g: PatchProbeGlobal, ctor: keyof PatchProbeGlobal): object | undefined =>
  (g[ctor] as Ctor | undefined)?.prototype;

/** One call per patched method, each refused by the native method (the patch's own code runs first and records nothing). */
export const PATCH_PROVOKES: ReadonlyArray<readonly [string, (g: PatchProbeGlobal) => unknown]> = [
  // An `<input>` cannot host a shadow root: NotSupportedError.
  [
    'Element.attachShadow',
    (g) => (g.document as Document).createElement('input').attachShadow({ mode: 'open' }),
  ],
  ['CSSStyleSheet.insertRule', (g) => newSheet(g).insertRule('}')], // SyntaxError
  ['CSSStyleSheet.deleteRule', (g) => newSheet(g).deleteRule(0)], // IndexSizeError: the sheet is empty
  ['CSSStyleSheet.replaceSync', illegalSheetCall('replaceSync')], // TypeError: not a CSSStyleSheet
  ['CSSStyleSheet.replace', illegalSheetCall('replace')], // rejects TypeError, created at the call
  ['CSSGroupingRule.insertRule', (g) => groupingRule(g).insertRule('}')], // SyntaxError
  ['CSSGroupingRule.deleteRule', (g) => groupingRule(g).deleteRule(0)], // IndexSizeError
  [
    'CSSStyleDeclaration.setProperty',
    (g) => computedStyle(g).setProperty('color', 'red'), // NoModificationAllowedError: a computed style is read-only
  ],
  ['CSSStyleDeclaration.removeProperty', (g) => computedStyle(g).removeProperty('color')],
  ['HTMLInputElement.value', (g) => illegalSet(prototypeOf(g, 'HTMLInputElement'), 'value')],
  ['HTMLInputElement.checked', (g) => illegalSet(prototypeOf(g, 'HTMLInputElement'), 'checked')],
  ['HTMLSelectElement.value', (g) => illegalSet(prototypeOf(g, 'HTMLSelectElement'), 'value')],
  [
    'HTMLSelectElement.selectedIndex',
    (g) => illegalSet(prototypeOf(g, 'HTMLSelectElement'), 'selectedIndex'),
  ],
  ['HTMLTextAreaElement.value', (g) => illegalSet(prototypeOf(g, 'HTMLTextAreaElement'), 'value')],
  [
    'HTMLOptionElement.selected',
    (g) => illegalSet(prototypeOf(g, 'HTMLOptionElement'), 'selected'),
  ],
  // rrweb defines it on the observed DOCUMENT itself (not its prototype), once the first snapshot was taken.
  ['Document.adoptedStyleSheets', (g) => illegalSet(g.document, 'adoptedStyleSheets')],
];

const nothing = (): void => undefined;

/**
 * Provoke every patched method once and register what its refusal shows as the SDK's frames. Call it once a recording is running;
 * `done` is told when the probe has run. While the document is still LOADING, rrweb has not installed its observers' patches yet: it
 * installs them synchronously in its own window `load` listener (`recordAfter` defaults to `load`), so the probe waits for `load`.
 * That listener is registered by `record()`, BEFORE the recorder calls this (and a recording that ends cancels its probe, so a
 * restarted one registers its own after its `record()` too); listeners on one target run in registration order, so rrweb's always
 * runs first. The one task more after `load` is therefore DEFENSIVE, not required by any path measured (removing it still passes
 * the head-script e2e in all three engines): it covers a `load` listener of rrweb's added after this one, should a future
 * recorder path register them in the other order. The returned function
 * cancels a probe still waiting (the recording ended: its patches are gone, so the caller probes the next recording instead); it does
 * nothing once the probe ran. Never throws: a provoke that cannot run (an engine without the method) registers nothing useful, only
 * frames of this module, which are the SDK's anyway.
 */
export function probeRecorderPatches(
  g: PatchProbeGlobal = globalThis as unknown as PatchProbeGlobal,
  mark: (provoke: () => unknown) => void = markSdkPatch,
  done: () => void = nothing,
): () => void {
  let cancelled = false;
  const probe = (): void => {
    if (cancelled) return;
    cancelled = true; // once
    for (const [, provoke] of PATCH_PROVOKES) {
      try {
        mark(() => provoke(g));
      } catch {
        // `markSdkPatch` never throws; an injected one is contained all the same
      }
    }
    try {
      done();
    } catch {
      // the caller's bookkeeping must not escape into a `load` listener or a timer
    }
  };
  try {
    if (g.document?.readyState === 'loading') {
      let timer: unknown;
      const onLoad = (): void => {
        if (cancelled) return;
        if (typeof g.setTimeout === 'function') timer = g.setTimeout(probe, 0);
        else probe();
      };
      // Called as methods of the realm (`this` is the window).
      (g as Required<Pick<PatchProbeGlobal, 'addEventListener'>>).addEventListener('load', onLoad, {
        once: true,
      });
      return () => {
        if (cancelled) return;
        cancelled = true;
        try {
          g.removeEventListener?.('load', onLoad);
          if (timer !== undefined) g.clearTimeout?.(timer);
        } catch {
          // the flag above already keeps it from probing
        }
      };
    }
  } catch {
    // a realm whose document cannot be read, or that cannot listen for `load`: probe now
  }
  probe();
  return nothing;
}

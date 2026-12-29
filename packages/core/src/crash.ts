// Structured crash.json builder. The JS SDK's error reports carry a raw stack STRING in request.json.description; the backend crash
// pipeline instead needs a structured `crash.json` (Android managed-exception parity) with per-frame
// `debug_id` (each bundle/chunk its own source-map). This composes the existing `parseV8Stack` +
// `applyDebugIds` primitives into that container. Runtime-portable: the runtime-specific stack parser +
// debug-id registration global are injected seams (browser passes its multi-engine parser).

import { type EnvironmentEnvelope, redactEmails, sanitizeErrorMessage } from '@bugsee/protocol';
import {
  JSONStringify,
  MathMax,
  MathMin,
  NumberIsInteger,
  ObjectFreeze,
  ObjectGetOwnPropertyDescriptor,
  ObjectKeys,
  ReflectApply,
} from '@bugsee/util';
import { JsonLimitError, jsonTree, lenientJsonTree } from './bounded-json';
import { applyDebugIds } from './debug-id';
import {
  aggregateMembersOf,
  isErrorLike,
  isGenuineError,
  readField,
  stringField,
} from './error-like';
import { sharedRegistry } from './shared-registry';
import {
  type FrameContext,
  parseV8Stack,
  type StackFrame,
  scrubStackTextBounded,
  withoutPartialRedaction,
} from './stack';
import { cutAt } from './text-bound';

export { cutAt };

/** A crash.json stack frame: an Android-parity `trace` string + the structured `data` the worker
 *  symbolicates against + the per-frame source-map `debug_id`. */
export interface CrashFrame {
  trace: string;
  user: boolean;
  data?: { source?: string; member?: string; line?: number; column?: number };
  debug_id?: string;
  /**
   * Excluded from the grouping location (the worker skips `hidden` frames when it picks the crash
   * location) while still shown in the trace. Set by `logException({ skipFrames })`.
   */
  hidden?: boolean;
  /**
   * Local variables in scope at this frame — `{ name: stringified-value }`, already scrubbed and capped
   * by the capturing tier. Absent unless the platform captured them.
   */
  variables?: Record<string, string>;
  /** Source lines around this frame, when the platform read them. */
  context?: FrameContext;
  /**
   * `'call'` marks the frame where a platform API was CALLED, not where an exception was thrown: an async
   * rejection (`video.play()`, clipboard, …) has no stack of its own, so the SDK records the call site.
   * Absent on every thrown frame; a viewer that does not know the field ignores it.
   */
  origin?: 'call';
}

/**
 * The `source_*` provenance triple (report-bundle-structure §crash.json common header), which makes a
 * crash.json SELF-DESCRIBING — routable from the document alone, without the `request.json` environment.
 *
 * This matters because the two do not travel together: on the backend's resymbolication path `crash.json`
 * is read from object storage while the environment comes from a separate database read, so a crash with
 * no provenance of its own is unroutable whenever that environment is missing or partial.
 *
 * `source_arch` is deliberately absent. The MIRROR RULE says each key is a copy of the corresponding
 * `environment` value taken from the same source of truth — never an independent probe — and a producer
 * omits any key it has no environment counterpart for. The JS SDK reports no `hardware.arch`.
 */
export interface CrashProvenance {
  /** The SDK family — the backend's routing key, read BEFORE `platform.type`. Mirrors `environment.sdk.type`. */
  source_sdk?: 'javascript';
  /**
   * The originating platform — the OS, as `environment.platform.type` reports it (the Rust SDK's
   * conformance suite asserts the two are equal). Mirrored by COPY, so it follows that field wherever
   * it goes; used as the platform fallback.
   */
  source_platform?: string;
}

/** A crash.json exception (Android managed-exception parity; recursive `cause` chain). */
export interface CrashException {
  name: string;
  reason?: string;
  /** Application-supplied exception domain (`logException({ domain })`; Android `ExceptionOptions.Domain`). */
  domain?: string;
  frames: CrashFrame[];
  cause?: CrashException;
  /**
   * A synthetic link for a thrown NON-Error `cause`: shown to the developer, never part of the grouping signature (the worker skips a
   * `display_only` cause in `common._construct_signature`), so adding it cannot regroup issues that already exist.
   */
  display_only?: boolean;
}

/** The crash.json bundle file — the Android managed-exception container the worker reads. */
export interface CrashJson extends CrashProvenance {
  exception_type: 'error';
  ndkCrash: false;
  handled: boolean;
  exception: CrashException;
}

/** The NATIVE crash.json — a Crashpad/native segfault (Electron/Node native addon). The worker keys off
 * `minidumpFile` (present) and stackwalks the attached `.dmp`; the exception + signal are derived there. */
export interface NativeCrashJson extends CrashProvenance {
  exception_type: 'native';
  ndkCrash: true;
  /** The name of the minidump file attached to the bundle (the worker downloads + stackwalks it). */
  minidumpFile: string;
}

/**
 * Add to a parsed stack before it becomes wire frames. Given the error the frames came from, returns the
 * frames to use (typically the same array with `variables` filled in).
 */
export type FrameEnricher = (
  error: unknown,
  frames: StackFrame[],
  /** Where this error sits in the report: `depth` 0 is the error being reported, 1+ are the errors in its `cause` chain. */
  info?: { depth: number },
) => StackFrame[];

/**
 * Chain frame enrichers left to right, each seeing what the previous added.
 *
 * Returns `undefined` for an empty list rather than an identity function, so a platform that enabled
 * nothing passes no `enrichFrames` at all and the crash path keeps its original array untouched.
 */
export function composeFrameEnrichers(
  enrichers: readonly FrameEnricher[],
): FrameEnricher | undefined {
  if (enrichers.length === 0) {
    return undefined;
  }
  return (error, frames, info) => {
    let current = frames; // a loop: old libraries replace `reduce` (#935)
    for (const enrich of enrichers) current = enrich(error, current, info);
    return current;
  };
}

export interface BuildCrashOptions {
  /** Runtime stack parser (default {@link parseV8Stack}; the browser tier injects its multi-engine parser). */
  parseStack?: (stack: string) => StackFrame[];
  /** Debug-ID registration global (default `globalThis`). */
  globalObject?: unknown;
  /** Whether this was a handled (logException) vs an uncaught crash. Default false. */
  handled?: boolean;
  /**
   * The CALLER's frames, for a thrown value that carries no stack of its own (see
   * {@link callSiteFrames}). Absent or empty keeps the previous frameless behaviour rather than losing the crash.
   * A function is asked only when they are needed: for an Error, only when it has no frames of its own (a stack stripped or
   * emptied; round 16 U1: its message marker grouped every call site of one message together), and never for its causes.
   */
  syntheticFrames?: StackFrame[] | (() => StackFrame[]);
  /**
   * The `syntheticFrames` are an ADAPTER's call site (a framework's frames, not the fault's): lead with the reason-keyed marker so it,
   * not a framework function, is the grouping location. The frames still ship behind it as context.
   */
  markerLeads?: boolean;
  /**
   * The display-only context THIS report shows after its chain (an adapter's component stack, see {@link attachDisplayOnlyContext});
   * `null` for none. Absent: the context attached to the error, TAKEN ({@link takeDisplayOnlyContext}): it applies to one report, so
   * the same instance reported again (an error the application reuses) shows none. Given, the attached one is left alone.
   */
  displayContext?: Error | null;
  /**
   * Last chance to add to the parsed frames before they become wire frames — the seam the node tier
   * attaches captured LOCAL VARIABLES through.
   *
   * It lives here rather than in the parser because it needs the ERROR, not just its stack string: the
   * locals were captured when that specific object was thrown, and matching them to any other error's
   * frames would be worse than attaching none. Runtime-portable: core defines the seam and never
   * implements one (the inspector is node-only).
   */
  enrichFrames?: FrameEnricher;
}

/** The Android cause-chain depth cap (matches the mobile serializer). */
const MAX_CAUSE_DEPTH = 10;

// A script URL's query and fragment (the page's `?session=…#/route` for an inline script, a cache-buster) and a blob URL's per-load UUID
// change on every page load: in the trace they made each load a new grouping signature (the worker signs on `trace` when nothing
// symbolicated the frame). Only the URL that STARTS the file is touched; a suffix after whitespace (Firefox's ` line 2 > eval`) stays.
const BLOB_FILE = /^blob:([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s?#]*|null)\/\S*/;
const URL_QUERY = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/;
// A PLAIN path (a bundler or server file, no scheme) can carry the same per-load suffix (`/srv/main.js?v=3`, `x.mjs#L12`). Cut only
// where it follows a file extension (a letter first) AND ends the file (nothing after it holds a `/` or `\`): a `?` or `#` inside a name
// (`a?b.js`, `c#/`), after a version (`v1.2#`) or in a DIRECTORY (`My.App#2/index.js`, `C:\proj.v2#x\a.js`) stays, so the files under
// such a folder never merge into one location. A query that itself holds a separator (`?from=a/b`) is therefore kept on a plain path.
const PATH_QUERY = /^([^\s?#]*\.[A-Za-z][A-Za-z0-9]*)[?#][^\s/\\]*(?=\s|$)/;
// Firefox and Safari give each INSTALL of an extension its own random host UUID (`moz-extension://<uuid>/`), so the same extension
// script is a different file for every user. Chrome's id is the extension's own, the same everywhere, and names which one it is: kept.
const PER_INSTALL_EXTENSION = /^(moz-extension|safari-web-extension):\/\/[^/\s?#]*/i;

/**
 * A frame file as a GROUPING location: a URL without its query and fragment (a plain path without one that follows its file
 * extension), a `blob:` URL collapsed to its origin, a per-install
 * extension UUID (`moz-extension://`, `safari-web-extension://`) replaced by `extension`. Used for the
 * crash frame's `trace` only: `data.source` keeps the full file (the `file → debug_id` join and what a reader sees), and the digits
 * of a reason or a path are never touched.
 */
export function stableFrameFile(file: string): string {
  const blob = BLOB_FILE.exec(file);
  if (blob !== null) return `blob:${blob[1] as string}${file.slice(blob[0].length)}`;
  const extension = PER_INSTALL_EXTENSION.exec(file);
  const stable =
    extension === null
      ? file
      : `${(extension[1] as string).toLowerCase()}://extension${file.slice(extension[0].length)}`;
  return stable.replace(URL_QUERY, '$1').replace(PATH_QUERY, '$1');
}

/** Format a frame as a single `at fn (file:line:col)` trace line — WITHOUT a debugId suffix (the debug_id
 *  is a separate structured field in the contract). The file is the grouping-stable one ({@link stableFrameFile}). */
function frameTrace(frame: StackFrame): string {
  const fn = frame.function ?? '<anonymous>';
  const file = frame.file === undefined ? undefined : stableFrameFile(frame.file);
  // `file:line:col`, `file:line` (an engine location without a column: the line still tells faults in one file apart), or `file`.
  const location =
    frame.line === undefined
      ? (file ?? '<unknown>')
      : frame.column === undefined
        ? `${file}:${frame.line}`
        : `${file}:${frame.line}:${frame.column}`;
  return `at ${fn} (${location})`;
}

function toCrashFrame(frame: StackFrame): CrashFrame {
  const data: NonNullable<CrashFrame['data']> = {};
  if (frame.file !== undefined) {
    data.source = frame.file;
  }
  if (frame.function !== undefined) {
    data.member = frame.function;
  }
  if (frame.line !== undefined) {
    data.line = frame.line;
  }
  if (frame.column !== undefined) {
    data.column = frame.column;
  }
  const crashFrame: CrashFrame = { trace: frameTrace(frame), user: isUserFrame(frame) };
  if (ObjectKeys(data).length > 0) {
    crashFrame.data = data;
  }
  if (frame.debugId !== undefined) {
    crashFrame.debug_id = frame.debugId;
  }
  if (frame.variables !== undefined) {
    crashFrame.variables = frame.variables;
  }
  if (frame.context !== undefined) {
    crashFrame.context = frame.context;
  }
  if (frame.origin !== undefined) {
    crashFrame.origin = frame.origin;
  }
  return crashFrame;
}

/**
 * Is this frame the APPLICATION's, as opposed to the SDK's or the runtime's?
 *
 * The SDK sits between the throw and the capture, so its own frames are on every stack it records.
 * Reporting them as the user's put SDK internals at the top of each trace and fed them into
 * grouping, which is what a reader has to skip past before reaching the fault.
 *
 * Deliberately narrow: only frames the SDK can identify with certainty — its own packages, and the
 * runtime's internal modules — are excluded. Third-party `node_modules` frames stay the user's;
 * treating every dependency as foreign is a defensible product choice, but a different one, and
 * getting it wrong hides the frame the reader actually needs.
 */
export function isUserFrame(frame: StackFrame): boolean {
  // Resolved here too, not only by a report: a caller may judge frames without building one (node's local variables). With the V8
  // parser, which reads nothing of another engine's stack, so a probe it cannot place waits for that engine's report parser.
  if (PENDING_WRAPPER_PROBES.length > 0) resolveWrapperProbes(parseV8Stack);
  const file = frame.file;
  if (file === undefined) return true; // nothing to judge by; assume the application's
  // A browser extension's script (content script, injected helper): another party's code running in the application's page.
  if (isExtensionFile(file) && !isOwnExtensionFile(file)) return false;
  // `node:internal/...`, `node:events` — the runtime's own modules, never application code.
  if (file.startsWith('node:')) return false;
  // The engine's own native code: JavaScriptCore's `[native code]`, V8's `<anonymous>` WITHOUT a line (a builtin such as
  // `new Promise`). `<anonymous>` WITH a line is code the application made with `new Function` / `eval`, so it stays the user's.
  if (isEngineFile(file, frame.line)) return false;
  // Bun's (measured, 1.4.5): its JS builtins `forEach (native:1:11)` / `new Promise (native:1:11)`, its host functions
  // `parse (unknown)` (no line), and its JSON parser `<parse> (:0)` (no file at all). Exact names only: `/srv/native`, `unknown.js`
  // and `unknown:3:4` are an application's files.
  if (
    file === BUN_BUILTIN ||
    (file === BUN_HOST && frame.line === undefined) ||
    file === BUN_PARSER
  ) {
    return false;
  }
  // A location the SDK registered as its own (`markSdkFrames`): how its frames are known when it is bundled into one file with the
  // application's, where no path can tell them apart.
  if (SDK_FRAME_LOCATIONS.has(locationKey(file, frame.line, frame.column))) return false;
  return !SDK_PACKAGE_FILE.test(file);
}

/**
 * Is this frame file a browser extension's script? The schemes extensions run under: `chrome-extension:` (Chromium, Edge, Brave, Opera),
 * `moz-extension:` (Firefox), `safari-web-extension:` (Safari), and the legacy `safari-extension:` / `ms-browser-extension:`. (Safari hides an
 * extension's URL from a page's stack as `webkit-masked-url://hidden/`; that is NOT counted here: it is not confirmed that only
 * extension code is masked, and a wrong guess would silently drop a whole application's errors.)
 */
export function isExtensionFile(file: string): boolean {
  return EXTENSION_SCHEME.test(file);
}
const EXTENSION_SCHEME = /^(?:chrome|moz|safari-web|safari|ms-browser)-extension:\/\//i;

// Anchored to the START of a URL (after the `(` / `@` / space of a frame line): `https://app/chrome-extension://x/a.js` is not one.
const EXTENSION_ORIGIN =
  /(?:^|[\s(@])((?:chrome|moz|safari-web|safari|ms-browser)-extension:\/\/[^/\s)@:]+)/i;
/**
 * The extension origin the SDK ITSELF runs under (`chrome-extension://<id>`), when the application is a browser extension (a content
 * script, a popup, a service worker): read once from this module's own stack. `undefined` on a web page or a server.
 */
export const OWN_EXTENSION_ORIGIN: string | undefined = (() => {
  try {
    // The first FRAME line only (this module's own), past a V8 `Error` header: an extension that merely wraps the load further down the
    // stack is not the SDK's own origin.
    const frame = (new Error().stack ?? '').split('\n').find((line) => /^\s*at\s|@/.test(line));
    return frame === undefined ? undefined : EXTENSION_ORIGIN.exec(frame)?.[1]?.toLowerCase();
  } catch {
    /* v8 ignore next -- defensive: reading a fresh Error's stack does not throw */
    return undefined;
  }
})();

/** Is this frame file under the extension the SDK itself is part of? Such an extension's own code is the application's. */
export function isOwnExtensionFile(file: string): boolean {
  return (
    OWN_EXTENSION_ORIGIN !== undefined && file.toLowerCase().startsWith(`${OWN_EXTENSION_ORIGIN}/`)
  );
}

/** Is this frame the engine's own code (no script behind it): JavaScriptCore's `[native code]`, a lineless V8 `<anonymous>`? */
export function isEngineFile(file: string, line: number | undefined): boolean {
  return file === NATIVE_CODE || (file === V8_ANONYMOUS && line === undefined);
}

const NATIVE_CODE = '[native code]';
const V8_ANONYMOUS = '<anonymous>';
const BUN_BUILTIN = 'native';
const BUN_HOST = 'unknown';
const BUN_PARSER = ':0';
/**
 * The SDK's published packages (`@bugsee/<name>`), by name. A bundler that FLATTENS a module path into a file name drops the `/` after
 * the scope (and webpack drops the `@` too), so `@bugsee_fan/x`, an unscoped `bugsee` or `bugsee_fan` package would read like ours but
 * for the name that follows: only these names are. `instrumentation-tests` `test/sdk-package-names.test.ts` keeps the list equal to
 * the workspace's published packages.
 */
// ONE string, split: a package name such as `capture` is also a system wire name, and none is spelled as a literal here (spec-drift).
const SDK_PACKAGE_NAMES = `
adapter-kit angular astro babel-plugin-component-annotate browser browser-utils bugsee bun bundler-plugin-core
capture cloudflare core electron elysia express fastify hapi hono integration-shims koa logger nestjs nextjs
node node-utils nuxt opentelemetry performance protocol react remix replay replay-canvas rrweb service solid
svelte svelte-plugin-component-annotate sveltekit trackers types util vercel-edge vite-plugin vue web-adapter
webpack-plugin webview webworker
`
  .trim()
  .split(/\s+/);
/** A flattened `@bugsee/<name>`: one of ours, then the flattened path goes on (`_`) or the file's extension starts (`.`). */
const FLATTENED_SDK_PACKAGE = `bugsee_(?:${SDK_PACKAGE_NAMES.join('|')})[_.]`;
/**
 * The SDK's published packages, as a path or as a bundler names the file. Each form is anchored so an APPLICATION file that merely
 * mentions bugsee (`src/bugsee-client.ts`, an unscoped `bugsee-tools` package, `@acme/bugsee-helpers`) is not mistaken for ours:
 *  - `/@bugsee/…` (`%40` is the `@` of a URL-encoded path);
 *  - a Turbopack chunk named after the module path its modules SHARE (`node_modules_%40bugsee_bugsee_index_mjs_<hash>.js`; measured on a
 *    Next build: a chunk is named by the common path prefix of its modules, so it holds only the SDK's);
 *  - a Vite pre-bundled dependency (`/.vite/deps/@bugsee_browser.js`, one file per package entry);
 *  - a webpack VENDOR chunk that starts with the SDK (`vendors-node_modules_bugsee_browser_…`): a vendor chunk holds only
 *    `node_modules`, so never application code. A webpack chunk that mixes application modules is not matched.
 * The three flattened forms name one of {@link SDK_PACKAGE_NAMES}.
 */
const SDK_PACKAGE_FILE = new RegExp(
  [
    String.raw`[/\\](?:@|%40)bugsee[/\\]`,
    `node_modules_(?:@|%40)${FLATTENED_SDK_PACKAGE}`,
    String.raw`[/\\]\.vite[/\\]deps(?:_temp_[^/\\]*)?[/\\](?:@|%40)${FLATTENED_SDK_PACKAGE}`,
    String.raw`[/\\]vendors-node_modules_${FLATTENED_SDK_PACKAGE}`,
  ].join('|'),
  'i',
);

/** The SDK's own frame locations (file, line, column), registered by `markSdkFrames`. Process-wide: every client, and every copy of core, shares them. */
const SDK_FRAME_LOCATIONS = sharedRegistry('sdkFrameLocations', () => new Set<string>());
const locationKey = (file: string, line: number | undefined, column: number | undefined): string =>
  `${line}:${column}:${file}`;

/**
 * Register frames as the SDK's own, by exact location (file, line and column): a crash frame there is then never the user's, so it is
 * never the grouping location. For SDK code that sits on an application's stack (the rejection hook's Promise wrapper) and is bundled
 * into the same file as the application's code. A frame without a line and column is not registered (it would match too much).
 * @internal
 */
export function markSdkFrames(frames: readonly StackFrame[]): void {
  for (const frame of frames) {
    if (frame.file !== undefined && frame.line !== undefined && frame.column !== undefined) {
      SDK_FRAME_LOCATIONS.add(locationKey(frame.file, frame.line, frame.column));
    }
  }
}

/** Probes taken by `markSdkWrapper` / `markSdkPatch`, not yet resolved into locations (that needs the report's stack parser), with the
 *  parsers that could not place each one: asked once, never again (a parser is a pure function of the stack). */
interface WrapperProbe {
  outer: string;
  inner: string;
  /** How many top frames of `inner` are not the wrapper's: 1, the thrower (`markSdkWrapper`); 0, none (`markSdkPatch`). */
  skip: number;
  failed: Set<(stack: string) => StackFrame[]>;
}
const PENDING_WRAPPER_PROBES = sharedRegistry('pendingWrapperProbes', (): WrapperProbe[] => []);
/** A probe that never resolves (an engine whose stack the parser cannot read) is kept, so their number is bounded. */
const MAX_PENDING_WRAPPER_PROBES = 64;
const PROBE_THROW: object = ObjectFreeze({});
/**
 * The probes already taken (pending or resolved), by what is particular to each: its stack down to its caller. The same probe taken
 * again (every relaunch probes every wrapper again, from another call path) is a repeat: never pending twice, so repeats cannot fill
 * the bound. Bounded too (the SDK has a few dozen probe sites); past it, repeats are only bounded by the pending cap.
 */
const TAKEN_PROBES = sharedRegistry('takenProbes', () => new Set<string>());
const MAX_TAKEN_PROBES = 256;

/**
 * @internal exported for its tests.
 * What is particular to a probe: the lines of `inner` ABOVE the caller of the probe function. The outer stack is [the probe function,
 * its caller, ...] and the inner one [..., the probe function, its caller, ...]: the probe function's own line differs between the two
 * (where it makes the outer error vs where it calls in), so the first line of `outer` found in `inner` is the caller's, at its exact
 * location. Found by the line, not by aligning the two ENDS: V8 cuts both at `Error.stackTraceLimit` frames from the top, and the inner
 * stack, deeper by the wrapper's frames, is cut higher up the caller's path. A blank line (the trailing newline of a Firefox or WebKit
 * stack) is no one's, and the inner's first line is never the cut (a V8 header both share). No caller found: the whole inner.
 */
export function probeKey(outer: string, inner: string): string {
  const innerLines = inner.split('\n');
  for (const line of outer.split('\n')) {
    if (line.trim() === '') continue;
    const at = innerLines.indexOf(line);
    if (at > 0) return innerLines.slice(0, at).join('\n');
  }
  return inner;
}

/** Keep a probe unless it repeats one already taken (see {@link probeKey}). */
function keepProbe(outer: string, inner: string, skip: number): void {
  const key = probeKey(outer, inner);
  if (TAKEN_PROBES.has(key) || PENDING_WRAPPER_PROBES.length >= MAX_PENDING_WRAPPER_PROBES) return;
  if (TAKEN_PROBES.size < MAX_TAKEN_PROBES) TAKEN_PROBES.add(key);
  PENDING_WRAPPER_PROBES.push({ outer, inner, skip, failed: new Set() });
}

/**
 * Read a rejection of `result` when it is a thenable of ANY kind, through its own `then`: a page that replaced the global Promise
 * (zone.js, in most Angular applications) still gets NATIVE promises from DOM methods, which are not `instanceof` the global, and a
 * rejection left unread there is an unhandled rejection in the application's page (and a report of our own detector).
 */
function readRejection(result: unknown, take: (reason: unknown) => void): void {
  if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
    const then = (result as { then?: unknown }).then;
    if (typeof then === 'function') ReflectApply(then, result, [undefined, take]);
  }
}
const ignore = (): void => undefined;

/**
 * THE way an SDK wrapper on the application's path (the fetch, XHR, WebSocket, EventSource, sendBeacon and WebTransport interceptors,
 * the rejection hook's Promise) registers its frames as the SDK's own. `invoke(thrower)` must call the wrapper so that it calls
 * `thrower` exactly where it calls the function it wraps. The stack inside the thrower then holds the wrapper's frames at the very
 * locations they have when the wrapped function throws or rejects for the application (a native `fetch` failing, `new WebSocket`
 * refusing a URL), and those locations are registered with `markSdkFrames`: never the user's, so never the grouping location, even
 * when the SDK is bundled into the application's own file. Taken now and resolved by the next report (which has the engine's stack
 * parser); the frames between the thrower and this function are the wrapper's, found by this function's own frame, so it needs no
 * knowledge of how an engine or a minifier names anything. Never throws; a probe that cannot be read registers nothing.
 * @internal
 */
export function markSdkWrapper(
  invoke: ProbeInvoke,
  quiet: (run: () => void) => void = (run) => run(),
): void {
  if (probesDeferred) {
    deferProbe(invoke, quiet);
    return;
  }
  try {
    const taken = takeProbe(invoke);
    if (taken !== undefined) keepProbe(taken[0], taken[1], 1);
  } catch {
    // best effort: the wrapper's frames simply stay as they were
  }
}

type ProbeInvoke = (thrower: (...args: never[]) => never) => unknown;

/** The probe itself: its two stacks, whose common caller is whoever called this. */
function takeProbe(invoke: ProbeInvoke): [outer: string, inner: string] | undefined {
  const outer = new Error().stack;
  let inner: string | undefined;
  try {
    // An async wrapper rejects instead of throwing: read, so the probe never leaves an unhandled rejection in the page.
    readRejection(
      invoke(() => {
        inner = new Error().stack;
        throw PROBE_THROW;
      }),
      ignore,
    );
  } catch {
    // the probe's own throw, or the wrapper refusing the probe before reaching it
  }
  return typeof outer === 'string' && typeof inner === 'string' ? [outer, inner] : undefined;
}

let probesDeferred = false;
let deferred = 0;
/** A script has a dozen probe sites; repeats (a restart) must not fill the pending probes another copy of the SDK shares. */
const MAX_DEFERRED_PROBES = 32;

/**
 * For the injected WebView scripts, where a probe at document start is page-load time (#922): from now on a probe is only put by, in the
 * shape every copy of core reads, and taken when a copy first reads it (this script or another SDK in the same realm, building a crash).
 * @internal
 */
export function deferSdkProbes(on = true): void {
  probesDeferred = on;
}

function deferProbe(invoke: ProbeInvoke, quiet: (run: () => void) => void): void {
  if (
    deferred >= MAX_DEFERRED_PROBES ||
    PENDING_WRAPPER_PROBES.length >= MAX_PENDING_WRAPPER_PROBES
  ) {
    return;
  }
  deferred++;
  let stacks: [string, string] | undefined;
  const read = (): [string, string] => {
    if (stacks === undefined) {
      stacks = ['', '']; // once, whatever happens: a parser places nothing in an empty stack
      // (A throw is contained where every probe is read: `resolveWrapperProbes`.)
      quiet(() => {
        stacks = takeProbe(invoke) ?? ['', ''];
      });
    }
    return stacks;
  };
  PENDING_WRAPPER_PROBES.push({
    get outer() {
      return read()[0];
    },
    get inner() {
      return read()[1];
    },
    skip: 1,
    failed: new Set(),
  });
}

/**
 * `markSdkWrapper` for a patch whose original cannot be swapped for a thrower: a vendored library's (rrweb's CSSOM and `attachShadow`
 * patches hold the native method in their own closure). `provoke` calls the patched method so that the NATIVE method throws (or, for
 * a promise-returning one, rejects with an error it creates at once): every frame of that error above this function is the patch's,
 * the native method having none a parser places, and is registered the same way. A provoke that neither throws nor rejects with a
 * stack registers nothing. Never throws, and a rejection it reads is handled.
 * @internal
 */
export function markSdkPatch(provoke: () => unknown): void {
  try {
    const outer = new Error().stack;
    const take = (error: unknown): void => {
      const inner = stackOf(error);
      if (typeof outer === 'string' && inner !== undefined) keepProbe(outer, inner, 0);
    };
    let result: unknown;
    try {
      result = provoke();
    } catch (error) {
      take(error);
    }
    readRejection(result, take);
  } catch {
    // best effort: the patch's frames simply stay as they were
  }
}

/** Turn the pending probes into registered locations with `parseStack`; one this parser cannot place stays for another parser. */
function resolveWrapperProbes(parseStack: (stack: string) => StackFrame[]): void {
  for (let i = PENDING_WRAPPER_PROBES.length - 1; i >= 0; i--) {
    const probe = PENDING_WRAPPER_PROBES[i] as WrapperProbe;
    if (probe.failed.has(parseStack)) continue;
    let boundary = -1;
    let frames: StackFrame[] = [];
    try {
      // The outer stack is [this probe function, its caller, ...]; the inner one ends [..., this probe function, its caller, ...]. The
      // caller is found at its EXACT location (a minifier may give a wrapper the probe function's own short name in the same file),
      // and the frame above it must be the probe function.
      const [anchor, caller] = parseStack(probe.outer);
      if (anchor !== undefined && caller !== undefined) {
        frames = parseStack(probe.inner);
        const at = frames.findIndex(
          (frame) =>
            frame.function === caller.function &&
            frame.file === caller.file &&
            frame.line === caller.line &&
            frame.column === caller.column,
        );
        const probeFrame = frames[at - 1];
        if (probeFrame?.function === anchor.function && probeFrame?.file === anchor.file) {
          boundary = at - 1;
        }
      }
    } catch {
      // a parser that throws places nothing
    }
    if (boundary === -1) {
      probe.failed.add(parseStack); // this parser cannot place it: left for another
      continue;
    }
    // [thrower?, ...wrapper frames, the probe function, its caller]: the frames above the probe function are the wrapper's.
    markSdkFrames(frames.slice(probe.skip, boundary));
    PENDING_WRAPPER_PROBES.splice(i, 1);
  }
}

/**
 * @internal shared by the platform packages; not part of the public API.
 * The error's stack as a string, else undefined. `stack` is writable and engines disagree on its type, so an object, a number or null
 * there used to throw out of `parseStack(...).split` and take the report with it; a throwing getter is contained the same way.
 */
export function stackOf(error: unknown): string | undefined {
  try {
    const stack = (error as { stack?: unknown }).stack;
    return typeof stack === 'string' ? stack : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `stackOf` that always leads with `Name: message`. V8 stacks carry that header; Firefox and WebKit stacks are frames only, so a
 * description line built from the bare stack lost the error's own message there. Undefined when there is no stack.
 * @internal shared by the platform packages; not part of the public API.
 */
export function stackWithHeader(error: unknown): string | undefined {
  const stack = stackOf(error);
  if (stack === undefined) return undefined;
  const message = stringField(error, 'message');
  if (message === '' || stack.includes(message)) return stack;
  return `${stringField(error, 'name') || 'Error'}: ${message}\n${stack}`;
}

/**
 * Runs the frame enricher CONTAINED. Enrichers are platform code handed arbitrary application values (a non-Error `cause`, a hostile
 * object); one that throws must cost the enrichment, never the report.
 */
function enrichSafely(
  enrichFrames: FrameEnricher | undefined,
  value: unknown,
  frames: StackFrame[],
  depth: number,
): StackFrame[] {
  if (enrichFrames === undefined) return frames;
  try {
    return enrichFrames(value, frames, { depth });
  } catch {
    return frames;
  }
}

/** The display-only context attached to a REPORTED error (see {@link attachDisplayOnlyContext}). Shared by every copy of core. */
const DISPLAY_CONTEXTS = sharedRegistry('displayContexts', () => new WeakMap<object, Error>());

/** The depth of the last link a report shows below `error` (0: no cause), walked as `linkOf` walks it, at most `MAX_CAUSE_DEPTH`. */
function shownChainDepth(error: object): number {
  const seen = new Set<unknown>([error]);
  let value: unknown = error;
  let depth = 0;
  while (depth < MAX_CAUSE_DEPTH) {
    const next = readField(value, 'cause');
    if (next === undefined || next === null || (typeof next === 'string' && next.trim() === ''))
      break;
    if (typeof next === 'object' || typeof next === 'function') {
      if (seen.has(next)) break;
      seen.add(next);
    }
    depth++;
    if (!isErrorLike(next)) break; // a value that is not an Error is a link of its own, and the last
    value = next;
  }
  return depth;
}

/**
 * Attach CONTEXT to an error the adapter is about to report (a framework's component stack): the report shows it as the LAST link
 * of the error's `cause` chain, `display_only` (shown, never a grouping input). Nothing is written into the error or its causes: a
 * cause is often an object the application REUSES (`const offline = new Error('offline')`), and writing the context into it showed
 * one component's stack on every later report through that cause. Kept beside the error (a WeakMap) until the FIRST report of that
 * instance takes it ({@link takeDisplayOnlyContext}), whichever path files it; attached again before that, the latest replaces it. A
 * later report of the same instance shows none. Returns `false`, attaching nothing, when the chain a
 * report shows has no room left (the context would be an 11th link, never shown) or `reported` is not an Error. Never throws.
 * @internal
 */
export function attachDisplayOnlyContext(reported: unknown, context: Error): boolean {
  // Never throws without a try: `isErrorLike` and `readField` contain whatever a hostile value does.
  if (!isErrorLike(reported) || shownChainDepth(reported) >= MAX_CAUSE_DEPTH) return false;
  DISPLAY_CONTEXTS.set(reported, context);
  return true;
}

/**
 * The context attached to `error` with {@link attachDisplayOnlyContext}, if any, left in place (a read for tests and diagnostics).
 * @internal
 */
export function displayOnlyContextOf(error: object): Error | undefined {
  return DISPLAY_CONTEXTS.get(error);
}

/**
 * TAKE the context attached to `error`: return it and forget it. A context applies to the ONE report it was attached for: the
 * application reuses error instances (a module-level `new Error('offline')`), so a context left on one would show a component's
 * stack on a later, unrelated report through it. The report path takes it when the report is made ({@link buildCrashJson}, and
 * `logException` before anything else, so a report that files nothing still takes it). `undefined` for any value without one.
 * @internal
 */
export function takeDisplayOnlyContext(error: unknown): Error | undefined {
  // A WeakMap answers `undefined` / `false` for a primitive (never a throw), so any value can be asked.
  const context = DISPLAY_CONTEXTS.get(error as object);
  DISPLAY_CONTEXTS.delete(error as object);
  return context;
}

/**
 * Forget `context` on `error` when it is STILL the one attached: a caller that attached it for a report that will never be made (held
 * across a launch that ended without a client, or dropped by a full backlog) undoes its own link, never one attached since. Never throws.
 * @internal
 */
export function detachDisplayOnlyContext(error: unknown, context: Error): void {
  if (DISPLAY_CONTEXTS.get(error as object) === context) DISPLAY_CONTEXTS.delete(error as object);
}

/** Append `context` after the last link of the built chain, when the chain has room and does not show it yet. */
function appendDisplayContext(
  context: Error | undefined,
  exception: CrashException,
  build: (context: Error, depth: number) => CrashException,
  seen: Set<unknown>,
): void {
  if (context === undefined || seen.has(context)) return;
  let tail = exception;
  let depth = 0;
  while (tail.cause !== undefined) {
    tail = tail.cause;
    depth++;
  }
  if (depth >= MAX_CAUSE_DEPTH) return; // full (a chain that grew after attaching): a signed link is never cut for it
  seen.add(context);
  // Display-only HERE, as this report's context: the object itself is not marked, so it stays signed wherever it is a cause.
  const link = build(context, depth + 1);
  link.display_only = true;
  tail.cause = link;
}

function buildException(
  error: Error,
  parseStack: (stack: string) => StackFrame[],
  globalObject: unknown,
  seen: Set<unknown>,
  depth: number,
  enrichFrames?: FrameEnricher,
  callSite?: { frames: () => StackFrame[]; markerLeads: boolean },
): CrashException {
  const stack = stackOf(error);
  const parsed = stack !== undefined ? parseStack(stack) : [];
  applyDebugIds(parsed, { globalObject, parseStack });
  // Runs per exception in the `cause` chain, not just the outermost: the frames that matter are often
  // the original cause's, and a chained error is exactly where "which value was it, three throws ago"
  // is hardest to answer from the stack alone.
  const frames = enrichSafely(enrichFrames, error, parsed, depth);
  // Frames an enricher supplied (the call site of a stackless async rejection) were parsed after the stamp above. The worker
  // symbolicates by per-frame debug_id BEFORE it signs, so without one the grouping location is the minified position.
  if (frames !== parsed) {
    applyDebugIds(frames, { globalObject, parseStack });
  }

  const name = errorName(error);
  const message = stringField(error, 'message');
  // Still no frame (a stack stripped, emptied or never filled): the backend emits no grouping signature without a top frame, so
  // the message stands in as the locator, exactly as for a non-Error (see syntheticException).
  // A frameless CAUSE too: the worker takes the top location only from the INNERMOST signed link (common._construct_signature), so a
  // frameless innermost cause left the whole report without a signature. The link's reason is already signed, so the marker adds no split.
  // The REPORTED Error with none (only it is given `callSite`): the caller's frames locate it, as they do a thrown non-Error (round 16 U1:
  // the marker alone grouped every call site of one message together); an adapter's call site ships behind the marker.
  const marker: StackFrame = { function: clip(message, name, true) };
  let located = frames;
  if (frames.length === 0) {
    const caller = callSite?.frames() ?? [];
    stampDebugIds(caller, { globalObject, parseStack });
    // Through the enricher too, as a non-Error's caller frames are (round 17: locals and source context); stamped again when it supplied
    // frames of its own.
    const enrichedCaller =
      caller.length === 0 ? caller : enrichSafely(enrichFrames, error, caller, depth);
    if (enrichedCaller !== caller) stampDebugIds(enrichedCaller, { globalObject, parseStack });
    located = locatedBy(marker, enrichedCaller, callSite?.markerLeads === true);
  }
  const exception: CrashException = { name, frames: located.map(toCrashFrame) };
  if (message) {
    exception.reason = message;
  }

  if (depth < MAX_CAUSE_DEPTH) {
    const link = (value: unknown): CrashException | undefined =>
      linkOf(value, parseStack, globalObject, seen, depth, enrichFrames);
    const cause = link(readField(error, 'cause'));
    if (cause !== undefined) {
      exception.cause = cause;
    }
  }
  return exception;
}

/**
 * One link of the chain below an exception (its `cause`). An error-like value is built like the outer
 * one; ANYTHING ELSE that was thrown (a string, an object) becomes a synthetic exception, because dropping it lost "why" exactly
 * where a wrapper had preserved it. Each object is visited once (a shared node, a cycle).
 */
function linkOf(
  value: unknown,
  parseStack: (stack: string) => StackFrame[],
  globalObject: unknown,
  seen: Set<unknown>,
  parentDepth: number,
  enrichFrames: FrameEnricher | undefined,
): CrashException | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined; // a blank cause says nothing
  if (typeof value === 'object' || typeof value === 'function') {
    if (seen.has(value)) return undefined;
    seen.add(value);
  }
  return isErrorLike(value)
    ? buildException(value, parseStack, globalObject, seen, parentDepth + 1, enrichFrames)
    : syntheticException(value, [], enrichFrames, { globalObject, parseStack }, parentDepth + 1);
}

/**
 * Stamp debug-ids onto a synthetic exception's frames, CONTAINED. Stamping parses every registered stack with the
 * injected `parseStack`; a parser that throws must cost the stamp, never the report. This path's frames used to be
 * parsed only inside `callSiteFrames`, which contains a failing parser, so an unguarded stamp would be a new way to lose
 * the report of a value that had no stack in the first place.
 */
function stampDebugIds(
  frames: StackFrame[],
  stamp: { globalObject: unknown; parseStack: (stack: string) => StackFrame[] },
): void {
  try {
    applyDebugIds(frames, stamp);
  } catch {
    // unstamped frames still ship; the worker falls back to the verbatim trace
  }
}

/**
 * The frames that locate a value with no stack of its own, given its CALLER's frames: none, the `marker` alone; an adapter's call site
 * (`markerLeads`: a framework's frames, not the fault's), the marker, then them as context; else from the first frame that is the
 * application's. Round 17: an SDK function that reports what it caught (a server adapter, a wrapper) calls `logException` itself, so its
 * own frames came first and every route collapsed onto one SDK location; they are never the location now, and with no application frame
 * left the marker leads.
 */
function locatedBy(marker: StackFrame, caller: StackFrame[], markerLeads: boolean): StackFrame[] {
  if (caller.length === 0) return [marker];
  if (markerLeads) return [marker, ...caller];
  const first = caller.findIndex(isUserFrame);
  return first < 0 ? [marker, ...caller] : caller.slice(first);
}

/**
 * The exception for a value that is NOT an Error.
 *
 * JS throws non-Errors routinely — a string, a plain object, a rejected promise's value — and
 * `logException` accepts them. Returning nothing here meant the bundle carried no `crash.json` at
 * all, so the report had a summary and nothing else and the backend answered "Crash data for the
 * issue was not found": an issue that exists, is counted, and cannot be acted on. A synthetic
 * exception makes it usable.
 *
 * The frames are the CALLER's, supplied by {@link callSiteFrames}. The value never had a stack, and the
 * SDK's own frames would describe the SDK rather than the fault — but strip those and what remains is
 * the application code that called us, which IS the fault site. Without them the backend emits no
 * grouping signature at all (worker/crash/managed/common.py:88), so every occurrence became a new
 * issue instead of another event on an existing one.
 */
function syntheticException(
  value: unknown,
  frames: StackFrame[] = [],
  enrichFrames: FrameEnricher | undefined,
  stamp: { globalObject: unknown; parseStack: (stack: string) => StackFrame[] },
  depth = 0,
  markerLeads = false,
): CrashException {
  // The enricher runs here too. It used to run only on the Error path, so `logException('payment
  // failed')` shipped frames with neither locals nor source context — on the one path where the frames
  // are the CALLER's own and a report-site capture lines up with them exactly. Offered even with NO frames: an enricher may SUPPLY them
  // (async-origin capture gives a cross-realm DOMException, which is not `instanceof Error`, its call site), and a frameless report has
  // no grouping signature at all. An enricher with nothing for a bare value returns it unchanged.
  // The caller-site frames are stamped BEFORE the enricher sees them, exactly as `buildException` stamps `parsed`: the
  // worker symbolicates by per-frame `debug_id` and a frame without one ships minified, with the report still `ready`.
  // Stamping only the enricher's replacement (`enriched !== frames`) left the common case, frames passed through
  // untouched, unstamped.
  stampDebugIds(frames, stamp);
  const enriched = enrichSafely(enrichFrames, value, frames, depth);
  if (enriched !== frames) {
    stampDebugIds(enriched, stamp); // frames an enricher SUPPLIED were never stamped above
  }
  // Through the SAME conversion a real Error's frames take, so a synthetic frame is indistinguishable
  // downstream: it carries `trace`, the `user` classification and any debug-id, and symbolicates the
  // same way.
  const isLink = depth > 0;
  // Rendered ONCE, uncut: the marker scrubs it before it cuts it (#688), `reason` is the cut of it.
  const fullReason = isLink ? renderLinkReason(value, false) : renderThrowable(value, false);
  const reason = cutReason(fullReason);
  // Still no frame (a stackless rejection thrown from a script that is not ours): the backend emits no grouping signature without a
  // top frame, so every occurrence became its own issue titled "String at Unknown location". The reason is the only locator
  // such a value has: a marker frame named by it groups equal reasons together and keeps different ones apart.
  // A reason-less object (`{}`, a nameless `Exception`) is named by its class: stable, and never its contents.
  const marker = markerFrame(value, fullReason);
  // An ADAPTER's call site (a framework hook that caught a thrown string) is the framework's frames, not the fault's: left as the location,
  // every such report would group under the same framework function. The marker leads (the backend takes the first user frame as the
  // location) and the framework frames still ship behind it as context.
  const located = locatedBy(marker, enriched, markerLeads);
  const exception: CrashException = { name: typeTag(value), frames: located.map(toCrashFrame) };
  if (reason !== '') {
    exception.reason = reason;
  }
  if (isLink) {
    exception.display_only = true;
  }
  return exception;
}

/** The `file` of a primitive's marker frame: says the value has no source location (rather than a bare `<unknown>`). */
const UNLOCATED_FILE = '<unlocated>';

/**
 * The marker frame that locates a value which carries no location of its own. The marker is also what the worker titles the issue by
 * ("<name> at <location>") and signs it on, so it must read as prose and stay stable per value (#626).
 *  - A PRIMITIVE that says nothing about itself (`null`, `undefined`, a boolean, a number, a bigint, a symbol, a blank string) is
 *    `<thrown null>` in `<unlocated>`: the title reads "Null at <thrown null> (<unlocated>)" instead of "Null at null (<unknown>)".
 *    Equal values keep sharing one location and different ones stay apart, exactly as before.
 *  - A non-blank string is named by its own text, and an object by its text or class: those already identify the report.
 * A reason-less object (`{}`, a nameless `Exception`) is named by its class: stable, and never its contents.
 */
function markerFrame(value: unknown, reason: string): StackFrame {
  // `reason` is the rendered text UNCUT: the clip scrubs it before it collapses and cuts it (#688).
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    return { function: clip(reason, typeTag(value), true) };
  }
  if (typeof value === 'string' && reason.trim() !== '') {
    return { function: clip(reason, typeTag(value), true) };
  }
  // A blank string is the only primitive with no text of its own. The text of a Symbol / BigInt is the application's: scrubbed before it is collapsed.
  return {
    function: clip(`<thrown ${reason.trim() === '' ? 'an empty string' : reason}>`, '', true),
    file: UNLOCATED_FILE,
  };
}

/**
 * A display name for a thrown value: the `name` a value gives ITSELF ({@link selfName}), else its class (constructor, else
 * the engine's tag), else its primitive type. A nameless Firefox XPCOM `Exception` adds its nsresult (`Exception 0xc1f30001`): the code
 * is the only stable thing it says. Never throws, and never shows the value's contents.
 */
function typeTag(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const named = selfName(value);
    if (named !== undefined) return named;
    const label = classOf(value);
    const code = nsresultOf(value);
    return code === undefined ? label : `${label} ${code}`;
  }
  if (value === null) return 'Null';
  // 'string' -> 'String', matching how the mobile SDKs label a thrown primitive.
  const type = typeof value;
  return type.charAt(0).toUpperCase() + type.slice(1);
}

/** An error class name: an identifier (`HttpError`, `NS_ERROR_FAILURE`), never free text such as a person's or a file's name. */
const ERROR_CLASS_NAME = /^[A-Za-z_$][\w$]*$/;
/** The longest own `name` taken as a class name: a class name is short, a blob of data is not. */
const MAX_CLASS_NAME = 64;

/**
 * The `name` an object gives ITSELF, when it says what KIND of error it is; `undefined` when the class must name it instead.
 *  - A REAL error (any realm, a DOMException) and a Firefox XPCOM `Exception`: its `name`, verbatim (the developer's class), when it
 *    is at most 64 characters: a longer one is a blob, not a class name, and the class names it.
 *  - Anything else (a plain or serialised error, an object only shaped like an error, an instance of a class that is not an Error):
 *    its OWN DATA `name`, when that is a string shaped like a class name (an identifier) of at most 64 characters. A bundler minifies
 *    class names (`class ApiError` becomes `e`, and a different letter next deploy), while a `name` field survives, so it groups
 *    stably. Never an inherited or accessor `name` (a File's file name, a form field's name: prototype accessors), never free text (an
 *    e-mail, a full name, a file name). The residual risk is a single-word own `name` that is data (`{ name: 'Jane' }`).
 * Never throws (a revoked proxy or a throwing trap answers `undefined`).
 */
function selfName(value: object): string | undefined {
  try {
    if (isGenuineError(value) || engineTag(value) === '[object Exception]') {
      const name: unknown = (value as { name?: unknown }).name;
      return typeof name === 'string' && name !== '' && name.length <= MAX_CLASS_NAME
        ? name
        : undefined;
    }
    const own = ObjectGetOwnPropertyDescriptor(value, 'name');
    const name: unknown = own !== undefined && 'value' in own ? own.value : undefined;
    return typeof name === 'string' && name.length <= MAX_CLASS_NAME && ERROR_CLASS_NAME.test(name)
      ? name
      : undefined;
  } catch {
    return undefined;
  }
}

/** The class of an object: its constructor's name, else the engine's tag (`[object Exception]` -> `Exception`), else `Object`. */
function classOf(value: object): string {
  try {
    const ctor = (value as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof ctor === 'string' && ctor !== '' && ctor !== 'Object') return ctor;
  } catch {
    // a revoked proxy or a throwing getter: the engine's tag below
  }
  return engineTag(value).slice('[object '.length, -1); // always `[object X]`
}

/** The `result` (nsresult) of a Firefox XPCOM `Exception`, as `0x` + 8 hex digits; undefined for anything else. */
function nsresultOf(value: object): string | undefined {
  if (engineTag(value) !== '[object Exception]') return undefined;
  const result = readField(value, 'result');
  return typeof result === 'number' && NumberIsInteger(result)
    ? `0x${(result >>> 0).toString(16).padStart(8, '0')}`
    : undefined;
}

/**
 * The exception NAME of an error-like: its own `name`, else its class, else `Error` (a serialised `{ message, stack }` has no class of
 * its own). What `crash.json` names it, so a summary built from it matches.
 * @internal
 */
export function errorName(value: unknown): string {
  const tag = typeTag(value);
  return tag === 'Object' ? 'Error' : tag;
}

/**
 * The report SUMMARY of an error-like: its message, else {@link errorName}. Never empty: an Error with an empty message and name
 * (or a Firefox `Exception` with neither) used to be summarised as `''`.
 * @internal
 */
export function errorSummary(value: unknown): string {
  return stringField(value, 'message') || errorName(value);
}

// The engine's own tag; a revoked proxy or a throwing `Symbol.toStringTag` getter makes even that throw.
const engineTag = (value: unknown): string => {
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return '[object Object]';
  }
};

// Values whose JSON says nothing (`{}` for a Set, a RegExp, a Map) or is pure noise (the bytes of a buffer): shown by class alone.
const isOpaque = (value: object): boolean =>
  ArrayBuffer.isView(value) ||
  value instanceof ArrayBuffer ||
  value instanceof Set ||
  value instanceof Map ||
  value instanceof WeakSet ||
  value instanceof WeakMap;

/** A bounded, never-throwing rendering of a thrown value for `exception.reason`. */
function renderThrowable(value: unknown, cut = true): string {
  const text = renderThrowableUnbounded(value);
  // `cut: false`: the caller scrubs the text BEFORE it cuts it (#688), so the cut here would come first.
  return cut ? cutReason(text) : text.trim() === '' ? '' : text;
}

/** `text` as an `exception.reason`: blank is none, one past {@link REASON_LIMIT} is cut. */
function cutReason(text: string): string {
  if (text.trim() === '') return '';
  return text.length > REASON_LIMIT ? `${cutAt(text, REASON_LIMIT - 1)}\u2026` : text;
}

const REASON_LIMIT = 1024;
/** The budget of a thrown object's JSON rendering: far past what a reason keeps ({@link REASON_LIMIT} characters). */
const REASON_JSON_LIMITS = { nodes: 4096, chars: 64 * 1024 };

/**
 * The reason of a synthetic LINK (a non-Error `cause`): a message when the value has one, else nothing. Never the value's JSON: an
 * object found behind a wrapper's `cause` is request/response/config data and can hold credentials, and unlike the top-level thrown
 * value (the application's own choice to throw it) nobody chose to report it.
 */
function renderLinkReason(value: unknown, cut = true): string {
  if (typeof value === 'object' && value !== null) {
    const message = stringField(value, 'message');
    return message.trim() === '' ? '' : renderThrowable({ message }, cut);
  }
  return renderThrowable(value, cut);
}

function renderThrowableUnbounded(value: unknown): string {
  // A function is NAMED, never printed: `String(fn)` is the application's source text, which must not leave the page.
  if (typeof value === 'function') {
    return stringField(value, 'name'); // guarded: a class with a throwing static `name` getter, or a Proxy
  }
  if (typeof value === 'object' && value !== null) {
    try {
      // The `message` read is inside the try too: a getter can throw, and so can a proxy.
      const message = (value as { message?: unknown }).message;
      if (typeof message === 'string' && message !== '') return message;
      if (value instanceof RegExp || value instanceof Date) return String(value);
      if (isOpaque(value)) return '';
      // A rejected fetch Response is `{}` in JSON; its status is the actionable part. Never its URL (it can carry tokens).
      if (engineTag(value) === '[object Response]') {
        const { status, statusText } = value as { status?: unknown; statusText?: unknown };
        if (typeof status === 'number') {
          return `HTTP ${status}${typeof statusText === 'string' && statusText !== '' ? ` ${redactEmails(sanitizeErrorMessage(statusText))}` : ''}`;
        }
      }
      // A circular or getter-throwing object must not take the report down with it. An empty `{}` / `[]` (a class instance whose fields
      // are prototype accessors, a Firefox `Exception`) says nothing: no reason, so the class labels it instead.
      // Bounded (round 15): JSON re-expands a shared part at every reference, so a thrown `{ a: x, b: x }` 64 levels deep never ended.
      // Over the budget, the part that fits, marked cut: the reason is clipped to REASON_LIMIT anyway.
      let json: string;
      try {
        json = JSONStringify(jsonTree(value, REASON_JSON_LIMITS));
      } catch (error) {
        if (!(error instanceof JsonLimitError)) throw error;
        json = `${JSONStringify(lenientJsonTree(value, REASON_JSON_LIMITS))}\u2026`;
      }
      return json === '{}' || json === '[]' ? '' : json;
    } catch {
      return engineTag(value);
    }
  }
  return String(value);
}

const DESCRIBE_LIMIT = 256;
/** What {@link clip} reads of a text before it scrubs and cuts it to {@link DESCRIBE_LIMIT}: 32x what it keeps (the scrub bound is fail-closed, #688). */
const CLIP_SCRUB_LIMIT = 8 * 1024;

/** One line, single spaces: the marker is a LOCATION (it becomes the title), and the raw text stays in `reason`. */
const collapseSpace = (text: string): string => text.replace(/\s+/g, ' ').trim();

// Scrubbed BEFORE the cut (#688): a thrown string can be a whole stack with a multi-line `data:` body, and a cut taken first can leave
// body lines the later description scrub reads as frames. The cut never ends in half a redaction marker.
const clip = (text: string, fallback = '', oneLine = false): string => {
  // `oneLine` (a marker frame, a title): the scrubbed text collapsed to one line AFTER the scrub, never before (a collapsed stack has no frame lines left to scrub).
  const read = scrubStackTextBounded(text, CLIP_SCRUB_LIMIT);
  const scrubbed = oneLine ? collapseSpace(read) : read;
  const out =
    scrubbed.length > DESCRIBE_LIMIT
      ? `${withoutPartialRedaction(cutAt(scrubbed, DESCRIBE_LIMIT - 1))}…`
      : scrubbed;
  // The fail-closed scrub bound can leave nothing (a long first line it had to drop): the caller's own short label stands in.
  return out === '' && fallback !== '' ? clip(fallback) : out;
};

/**
 * `tag` + `: ` + the message, clipped. The message is scrubbed BEFORE the tag is put in front of it (#688): the tag would take the
 * leading whitespace a frame line needs to be recognised, and a message that IS a stack would keep its first frame's `data:` body.
 */
function tagged(tag: string, message: string): string {
  const scrubbed = scrubStackTextBounded(message, CLIP_SCRUB_LIMIT);
  return clip(scrubbed.trim() === '' ? tag : `${tag}: ${scrubbed}`, tag);
}

/**
 * A thrown value found BEHIND another error (a `cause`, a member of an AggregateError), for a report DESCRIPTION line: a primitive keeps
 * its text, an object is its class and message only. Never the object's JSON; see {@link renderLinkReason}.
 */
export function describeCauseValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const tag = typeTag(value);
    const message = renderLinkReason(value, false);
    return tagged(tag, message);
  }
  return describeThrown(value);
}

/**
 * `Suppressed:` description lines for the members of an `AggregateError` (`Promise.any`): the stack when a member has one, else its
 * message; a non-Error member by class and message. In the DESCRIPTION, not crash.json: the worker signs `suppressed` with
 * unsymbolicated frames, which would change grouping on every deploy. Empty for anything that is not a real aggregate.
 */
export function describeSuppressed(error: unknown): string[] {
  return aggregateMembersOf(error).map(
    (member) =>
      `Suppressed: ${isErrorLike(member) ? (stackWithHeader(member) ?? stringField(member, 'message')) : describeCauseValue(member)}`,
  );
}

/** `description` with the aggregate's {@link describeSuppressed} lines appended (a report's description for an Error). */
export function withSuppressed(
  description: string | undefined,
  error: unknown,
): string | undefined {
  const lines = describeSuppressed(error);
  return lines.length === 0
    ? description
    : [description ?? '', ...lines].filter(Boolean).join('\n');
}

/**
 * One line for a thrown or rejected value, for a report SUMMARY. `String(value)` printed a plain object
 * as "[object Object]" and a class instance the same way, so `reject({ code: 'E1' })` produced an issue
 * titled with nothing. An object is shown as `Class: <message, else JSON>`; a primitive keeps its plain
 * text (a thrown string IS its own message); a function is named, never printed (its source is the
 * application's). Bounded to 256 characters, and never throws: a hostile getter or a circular object
 * falls back to the engine's own tag.
 */
export function describeThrown(value: unknown): string {
  try {
    if (typeof value === 'function') {
      const name = (value as { name?: unknown }).name;
      return typeof name === 'string' && name !== '' ? `Function: ${clip(name)}` : 'Function';
    }
    if (typeof value === 'object' && value !== null) {
      const reason = renderThrowable(value, false);
      const tag = typeTag(value);
      return tagged(tag, reason);
    }
    const text = String(value);
    return text.trim() === '' ? typeTag(value) : clip(text, typeTag(value)); // a blank string says nothing: its type does
  } catch {
    return clip(engineTag(value));
  }
}

/**
 * Apply the already-validated `logException` options that live in the crash document: stamp `domain` on
 * the outermost exception and mark its top `skipFrames` frames `hidden`, never the last one (Android/iOS `skipFrames`: the
 * frames stay in the trace but stop deciding the grouping location, so a wrapper or adapter does not
 * collapse every error it reports into one issue). Mutates and returns `crash`.
 */
export function applyExceptionOptions(
  crash: CrashJson,
  options: { domain?: string; skipFrames?: number },
  onError: (error: unknown) => void = () => undefined,
): CrashJson {
  if (options.domain !== undefined) {
    crash.exception.domain = options.domain;
  }
  if (options.skipFrames !== undefined) {
    // Hiding every frame leaves the worker no location or signature, so one frame always stays visible.
    const limit = MathMax(crash.exception.frames.length - 1, 0);
    if (options.skipFrames > limit) {
      onError(
        new Error(
          `logException: \`skipFrames\` (${options.skipFrames}) is not below the ${crash.exception.frames.length} frame(s) of the stack; clamped to ${limit}`,
        ),
      );
    }
    for (const frame of crash.exception.frames.slice(0, MathMin(options.skipFrames, limit))) {
      frame.hidden = true;
    }
  }
  return crash;
}

/**
 * Build the structured crash.json container from a thrown value. A non-Error gets a SYNTHETIC
 * exception rather than nothing at all — see {@link syntheticException}.
 */
export function buildCrashJson(error: unknown, options: BuildCrashOptions = {}): CrashJson {
  if (PENDING_WRAPPER_PROBES.length > 0) resolveWrapperProbes(options.parseStack ?? parseV8Stack);
  if (!isErrorLike(error)) {
    return {
      exception_type: 'error',
      ndkCrash: false,
      handled: options.handled ?? false,
      exception: syntheticException(
        error,
        typeof options.syntheticFrames === 'function'
          ? options.syntheticFrames()
          : options.syntheticFrames,
        options.enrichFrames,
        {
          globalObject: options.globalObject ?? (globalThis as unknown),
          parseStack: options.parseStack ?? parseV8Stack,
        },
        0,
        options.markerLeads === true,
      ),
    };
  }
  const parseStack = options.parseStack ?? parseV8Stack;
  const globalObject = options.globalObject ?? (globalThis as unknown);
  const seen = new Set<unknown>([error]);
  const { syntheticFrames } = options;
  const exception = buildException(
    error,
    parseStack,
    globalObject,
    seen,
    0,
    options.enrichFrames,
    syntheticFrames === undefined
      ? undefined
      : {
          frames: typeof syntheticFrames === 'function' ? syntheticFrames : () => syntheticFrames,
          markerLeads: options.markerLeads === true,
        },
  );
  appendDisplayContext(
    options.displayContext !== undefined
      ? (options.displayContext ?? undefined)
      : takeDisplayOnlyContext(error),
    exception,
    (context, depth) =>
      buildException(context, parseStack, globalObject, seen, depth, options.enrichFrames),
    seen,
  );
  return {
    exception_type: 'error',
    ndkCrash: false,
    handled: options.handled ?? false,
    exception,
  };
}

/**
 * Stamp the {@link CrashProvenance} triple onto a crash document, COPYING both values out of the
 * environment envelope that the same bundle emits as `request.json.environment`.
 *
 * Copying is the point. report-bundle-structure's mirror rule forbids an independent probe here: a
 * consumer substitutes `source_platform` for `environment.platform.type`, so two probes that could drift
 * would reintroduce the very disagreement the triple exists to eliminate. Taking both from the assembled
 * environment makes them incapable of disagreeing.
 *
 * Returns a new object — the {@link Report} holds the original, and a report can be assembled more than
 * once (capture recovery re-assembles a drained session).
 */
export function stampCrashProvenance<T extends CrashJson | NativeCrashJson>(
  crash: T,
  environment: EnvironmentEnvelope,
): T {
  return {
    ...crash,
    source_sdk: environment.sdk.type,
    source_platform: environment.platform.type,
  };
}

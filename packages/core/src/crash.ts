// Structured crash.json builder. The JS SDK's error reports carry a raw stack STRING in request.json.description; the backend crash
// pipeline instead needs a structured `crash.json` (Android managed-exception parity) with per-frame
// `debug_id` (each bundle/chunk its own source-map). This composes the existing `parseV8Stack` +
// `applyDebugIds` primitives into that container. Runtime-portable: the runtime-specific stack parser +
// debug-id registration global are injected seams (browser passes its multi-engine parser).
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { applyDebugIds } from './debug-id';
import { aggregateMembersOf, isErrorLike, readField, stringField } from './error-like';
import { type FrameContext, parseV8Stack, type StackFrame } from './stack';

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
  return (error, frames, info) =>
    enrichers.reduce((current, enrich) => enrich(error, current, info), frames);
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
   * {@link callSiteFrames}). Ignored for a real Error, which has its own. Absent or empty keeps the
   * previous frameless behaviour rather than losing the crash.
   */
  syntheticFrames?: StackFrame[];
  /**
   * The `syntheticFrames` are an ADAPTER's call site (a framework's frames, not the fault's): lead with the reason-keyed marker so it,
   * not a framework function, is the grouping location. The frames still ship behind it as context.
   */
  markerLeads?: boolean;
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

/** Format a frame as a single `at fn (file:line:col)` trace line — WITHOUT a debugId suffix (the debug_id
 *  is a separate structured field in the contract). */
function frameTrace(frame: StackFrame): string {
  const fn = frame.function ?? '<anonymous>';
  const location =
    frame.line !== undefined && frame.column !== undefined
      ? `${frame.file}:${frame.line}:${frame.column}`
      : (frame.file ?? '<unknown>');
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
  if (Object.keys(data).length > 0) {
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
  const file = frame.file;
  if (file === undefined) return true; // nothing to judge by; assume the application's
  // `node:internal/...`, `node:events` — the runtime's own modules, never application code.
  if (file.startsWith('node:')) return false;
  // The SDK's published packages. Anchored on the path separator so an APPLICATION file that merely
  // mentions bugsee (`src/bugsee-client.ts`) is not mistaken for one of ours.
  return !(file.includes('/@bugsee/') || file.includes('\\@bugsee\\'));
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

function buildException(
  error: Error,
  parseStack: (stack: string) => StackFrame[],
  globalObject: unknown,
  seen: Set<unknown>,
  depth: number,
  enrichFrames?: FrameEnricher,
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

  const name = stringField(error, 'name') || 'Error';
  const message = stringField(error, 'message');
  // Still no frame (a stack stripped, emptied or never filled): the backend emits no grouping signature without a top frame, so
  // the message stands in as the locator, exactly as for a non-Error (see syntheticException).
  // Only for the thrown value itself: a frameless CAUSE keeps no frames, because the worker signs the cause chain and a message with an id
  // in it would split issues that used to group.
  const located =
    frames.length > 0 || depth > 0 ? frames : [{ function: clip(collapseSpace(message) || name) }];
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
  const reason = isLink ? renderLinkReason(value) : renderThrowable(value);
  // Still no frame (a stackless rejection thrown from a script that is not ours): the backend emits no grouping signature without a
  // top frame, so every occurrence became its own issue titled "String at Unknown location". The reason is the only locator
  // such a value has: a marker frame named by it groups equal reasons together and keeps different ones apart.
  const marker: StackFrame = { function: clip(collapseSpace(reason) || '<no message>') };
  // An ADAPTER's call site (a framework hook that caught a thrown string) is the framework's frames, not the fault's: left as the location,
  // every such report would group under the same framework function. The marker leads (the backend takes the first user frame as the
  // location) and the framework frames still ship behind it as context.
  const located = enriched.length === 0 ? [marker] : markerLeads ? [marker, ...enriched] : enriched;
  const exception: CrashException = { name: typeTag(value), frames: located.map(toCrashFrame) };
  if (reason !== '') {
    exception.reason = reason;
  }
  if (isLink) {
    exception.display_only = true;
  }
  return exception;
}

/** A display name for a thrown value: its own `name`, else its class, else its primitive type. Never throws. */
function typeTag(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    // Two reads, each guarded on its own: a throwing `name` getter must not cost the class name.
    let named: unknown;
    try {
      named = (value as { name?: unknown }).name;
    } catch {
      named = undefined;
    }
    if (typeof named === 'string' && named !== '') return named;
    try {
      const ctor = (value as { constructor?: { name?: unknown } }).constructor?.name;
      return typeof ctor === 'string' && ctor !== '' ? ctor : 'Object';
    } catch {
      return 'Object'; // a revoked proxy or a throwing getter
    }
  }
  if (value === null) return 'Null';
  // 'string' -> 'String', matching how the mobile SDKs label a thrown primitive.
  const type = typeof value;
  return type.charAt(0).toUpperCase() + type.slice(1);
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
function renderThrowable(value: unknown): string {
  const text = renderThrowableUnbounded(value);
  if (text.trim() === '') return '';
  return text.length > REASON_LIMIT ? `${cutAt(text, REASON_LIMIT - 1)}\u2026` : text;
}

const REASON_LIMIT = 1024;

/** `text` cut to `end` UTF-16 units, backing off one when the cut would leave half of a surrogate pair (a lone surrogate is not valid UTF-8). */
function cutAt(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/**
 * The reason of a synthetic LINK (a non-Error `cause`): a message when the value has one, else nothing. Never the value's JSON: an
 * object found behind a wrapper's `cause` is request/response/config data and can hold credentials, and unlike the top-level thrown
 * value (the application's own choice to throw it) nobody chose to report it.
 */
function renderLinkReason(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const message = stringField(value, 'message');
    return message.trim() === '' ? '' : renderThrowable({ message });
  }
  return renderThrowable(value);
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
          return `HTTP ${status}${typeof statusText === 'string' && statusText !== '' ? ` ${statusText}` : ''}`;
        }
      }
      // A circular or getter-throwing object must not take the report down with it.
      return JSON.stringify(value) ?? String(value);
    } catch {
      return engineTag(value);
    }
  }
  return String(value);
}

const DESCRIBE_LIMIT = 256;

/** One line, single spaces: the marker is a LOCATION (it becomes the title), and the raw text stays in `reason`. */
const collapseSpace = (text: string): string => text.replace(/\s+/g, ' ').trim();

const clip = (text: string): string =>
  text.length > DESCRIBE_LIMIT ? `${cutAt(text, DESCRIBE_LIMIT - 1)}…` : text;

/**
 * A thrown value found BEHIND another error (a `cause`, a member of an AggregateError), for a report DESCRIPTION line: a primitive keeps
 * its text, an object is its class and message only. Never the object's JSON; see {@link renderLinkReason}.
 */
export function describeCauseValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    const tag = typeTag(value);
    const message = renderLinkReason(value);
    return clip(message === '' ? tag : `${tag}: ${message}`);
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
      const reason = renderThrowable(value);
      const tag = typeTag(value);
      return clip(reason === '' ? tag : `${tag}: ${reason}`);
    }
    return clip(String(value));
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
    const limit = Math.max(crash.exception.frames.length - 1, 0);
    if (options.skipFrames > limit) {
      onError(
        new Error(
          `logException: \`skipFrames\` (${options.skipFrames}) is not below the ${crash.exception.frames.length} frame(s) of the stack; clamped to ${limit}`,
        ),
      );
    }
    for (const frame of crash.exception.frames.slice(0, Math.min(options.skipFrames, limit))) {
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
  if (!isErrorLike(error)) {
    return {
      exception_type: 'error',
      ndkCrash: false,
      handled: options.handled ?? false,
      exception: syntheticException(
        error,
        options.syntheticFrames,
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
  return {
    exception_type: 'error',
    ndkCrash: false,
    handled: options.handled ?? false,
    exception: buildException(
      error,
      parseStack,
      globalObject,
      new Set<unknown>([error]),
      0,
      options.enrichFrames,
    ),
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

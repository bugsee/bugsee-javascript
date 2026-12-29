import {
  aggregateMembersOf,
  formatStack,
  type Interceptor,
  InterceptorBase,
  isErrorLike,
  isGenuineError,
  type LogEvent,
  markSdkWrapper,
  parseV8Stack,
  readField,
  SCRUB_INPUT_LIMIT,
  type StackFrame,
  scrubStackTextBounded,
  stackOf,
  stringField,
} from '@bugsee/core';
import type { LogLevelName } from '@bugsee/types';
import { jsonSafeStringify, ObjectEntries, ObjectKeys } from '@bugsee/util';
import { OwnedHook } from './owned-hook';
import { scrubStackLikeText, scrubStackLikeTextOverBound } from './stack-reflow';

// Cross-runtime console capture SOURCE: patches the global `console` methods, emits a
// LogEvent to client.hubs.log on each call, and calls through to the original so the app's own
// logging is preserved. `console` is universal across every target runtime, and patching
// `globalThis.console[method]` is the same technique everywhere, so this lives in the shared
// @bugsee/capture package rather than per platform.
//
// It is also LISTENABLE (extends InterceptorBase → the multi-key emitter): subscribers can observe the
// 'log' stage via `interceptor.on('log', e => …)`, in addition to the hub-based capture path.
//
// The only runtime-variable concern is argument FORMATTING: Node has util.format/inspect, others do
// not. The default formatter is a portable join + json-safe stringify; a platform wanting full
// fidelity injects its own `format` (e.g. node's util.format).

// `console` is a DOM/Node lib global; this package carries no such lib types, so reach it via a cast.
type ConsoleMethod = (...args: unknown[]) => void;
type ConsoleLike = Record<string, ConsoleMethod | undefined>;
const getConsole = (): ConsoleLike | undefined =>
  (globalThis as unknown as { console?: ConsoleLike }).console;

// console method → captured log level. log/info → info, debug → debug, warn → warning, error → error,
// trace → verbose.
//
// `trace` maps to `verbose`, not `debug` or a bespoke 'trace' string, for two reasons: (1)
// @bugsee/types#LogLevelName does not declare a `'trace'` member — `'verbose'` is the closest/lowest
// level it DOES declare — and (2) the viewer's own level-name→number map (viewer/src/app/features/
// recording/shared/js-sdk-resource-normalize.ts, LOG_LEVEL_NAME_TO_NUMBER) already maps BOTH `verbose`
// and `trace` to the same numeric severity (5, the lowest/most-verbose tier) — so `'verbose'` renders
// identically to how a literal `'trace'` would have, with no viewer/backend change required.
const DEFAULT_LEVELS: Record<string, LogLevelName> = {
  log: 'info',
  info: 'info',
  debug: 'debug',
  warn: 'warning',
  error: 'error',
  trace: 'verbose',
};

/** A stack-shaped string, scrubbed with the crash path's own bounded scrubber; any other text exactly as written (#707, #711). */
// Stack text in any layout (one frame per line, logger-prefixed, flattened onto one line, JSON-escaped) goes through the scrubber; see stack-reflow.ts.
// A text longer than the scrubber's bound is read only up to it, fail-closed: its layout past the cut is unknowable (the detector reads only that much, so it cannot
// vouch for what lies past it). A stack in any layout is cut back to its last frame boundary and scrubbed; any other text goes to the bounded scrubber whole
// (the same cut a long Error stack gets). `other` answers for a text that is no stack in any layout: as written, or (an Error's own stack) the bounded scrubber's.
const scrubStackString = (text: string, other: (text: string) => string): string =>
  text.length > SCRUB_INPUT_LIMIT
    ? (scrubStackLikeTextOverBound(text) ?? scrubStackTextBounded(text))
    : (scrubStackLikeText(text) ?? other(text));

const scrubIfStack = (text: string): string => scrubStackString(text, (as) => as);

/** The stack of an Error: scrubbed in any layout (a message may hold a flattened stack), and by the bounded scrubber even when nothing reads as one. */
const scrubErrorStack = (stack: string): string => scrubStackString(stack, scrubStackTextBounded);

// What a NESTED Error keeps (#711): its scrubbed stack, its own enumerable extras (`code`, `status`), its `cause` chain and an AggregateError's members,
// each scrubbed the same way. Bounded: a cause chain this deep, this many errors per console argument, this many extras per error.
const MAX_ERROR_DEPTH = 4;
const MAX_ERRORS = 32;
const MAX_ERROR_EXTRAS = 16;

/**
 * The `mapValue` hook of ONE console argument's serialization: a stack-shaped string value (`{ stack }`, `{ trace: err.stack }`) scrubbed, and a real
 * Error (which JSON prints as `{}`, its message and stack being non-enumerable) as its scrubbed stack alone, or, when it carries more (extras, a
 * `cause`, an AggregateError's members), as an object holding the scrubbed `stack` and those. Everything else is returned as it is (#707).
 *
 * The Errors an Error holds (cause, members, extras) are described HERE, whole, not left for the serializer to visit: the object returned for an Error is
 * a new one per visit, so the serializer's own cycle guard (which remembers the objects it returned) would never meet `err.cause = err` twice. The path
 * of Errors being described is the guard instead (a cycle becomes `"[Circular]"`, as the serializer writes one); the same Error twice as siblings is not a cycle.
 */
const nestedScrub = (): ((value: unknown) => unknown) => {
  // Made at the first Error: most console objects hold none.
  let active: WeakSet<object> | undefined;
  let described = 0;

  // The name and the message are the application's text and may hold a stack (`new Error(\`wrapped\n${inner.stack}\`)`): each is scrubbed, the serializer does not
  // visit a string returned for an Error.
  const plain = (error: object): string =>
    `${scrubIfStack(stringField(error, 'name') || 'Error')}: ${scrubIfStack(stringField(error, 'message'))}`;

  const member = (value: unknown, depth: number): unknown =>
    typeof value === 'object' && value !== null && isGenuineError(value)
      ? describe(value, depth)
      : value;

  const describe = (error: object, depth: number): unknown => {
    active ??= new WeakSet();
    if (active.has(error)) return '[Circular]';
    // Past the bounds an Error is its name and message (no frames, so nothing to scrub)
    if (depth > MAX_ERROR_DEPTH || ++described > MAX_ERRORS) return plain(error);
    active.add(error);
    try {
      const out: Record<string, unknown> = {};
      const stack = stackOf(error);
      let hasMore = false;
      if (stack !== undefined) {
        out.stack = scrubErrorStack(stack);
      } else {
        // No frames to show: the name and message stand in when something else is shown beside them (alone, it stays what JSON made of it: `{}`).
        out.message = plain(error);
      }
      let keys: string[] = [];
      try {
        keys = ObjectKeys(error).slice(0, MAX_ERROR_EXTRAS);
      } catch {
        // a proxy that refuses its keys has none to show
      }
      for (const key of keys) {
        if (key === 'stack' || key === 'cause') continue;
        const value = readField(error, key);
        // `this.name = 'ValidationError'` (the usual custom-Error idiom) is already the stack's first line: no extra
        if (
          (key === 'name' || key === 'message') &&
          typeof value === 'string' &&
          stack?.includes(value)
        )
          continue;
        out[key] = member(value, depth + 1);
        hasMore = true;
      }
      const cause = readField(error, 'cause');
      if (cause !== undefined) {
        out.cause = member(cause, depth + 1);
        hasMore = true;
      }
      const members = aggregateMembersOf(error);
      if (members.length > 0) {
        out.errors = members.map((m) => member(m, depth + 1));
        hasMore = true;
      }
      if (!hasMore) return stack === undefined ? error : out.stack;
      return out;
    } finally {
      active.delete(error);
    }
  };

  return (value) => {
    if (typeof value === 'string') return scrubIfStack(value);
    return typeof value === 'object' && value !== null && isGenuineError(value)
      ? describe(value, 0)
      : value;
  };
};

/**
 * Stringify one console argument: a string as-is unless it is a stack (`console.error(err.stack)`), Errors as their SCRUBBED stack,
 * objects as JSON with the same scrub on the stacks and Errors inside, else String.
 */
const stringifyArg = (arg: unknown): string => {
  if (typeof arg === 'string') {
    return scrubIfStack(arg);
  }
  if (isErrorLike(arg)) {
    // Any realm: an iframe/vm Error is not `instanceof Error` here and used to print as `{}`.
    // The stack is scrubbed with the crash path's own scrubber (`data:` bodies, URL credentials, query secrets in frame locations),
    // bounded and fail-closed, BEFORE anything downstream can cut it (#700). The name/message fallback carries no frames.
    const stack = stackOf(arg);
    return stack !== undefined
      ? scrubErrorStack(stack)
      : `${stringField(arg, 'name') || 'Error'}: ${stringField(arg, 'message')}`;
  }
  if (typeof arg === 'object' && arg !== null) {
    return jsonSafeStringify(arg, undefined, nestedScrub());
  }
  return String(arg);
};

/** Portable default console formatter: join the args with a space, stringifying each (no %-substitution). */
export const formatConsoleArgs = (args: readonly unknown[]): string =>
  args.map(stringifyArg).join(' ');

// `console.trace()`'s whole point is the stack trace — the real console prints one below the message —
// but LogEvent (core/events.ts) has no dedicated stack field, and widening it is outside this package's
// files. So the stack is appended to `message` itself: still lost with NO fix, still present (in the
// one field the wire format has) with this one.
//
// `Error.captureStackTrace(error, boundary)` is the same technique @bugsee/core's `callSiteFrames`
// (core/src/stack.ts) uses to drop an SDK's own frames from a captured stack: it removes every frame
// from the point of capture down through AND INCLUDING `boundary` (by function identity, not call
// depth — so routing through this one small helper before reaching `boundary` costs nothing), leaving
// the application's real call site on top. core/stack.ts's own header comment records it as available
// on Chromium, Firefox and WebKit as of 2026-08-26. Where it is unavailable, or the resulting stack has
// no parseable frames, this returns `message` unchanged — exactly today's (pre-fix) behavior — rather
// than guessing at a frame-count to drop; best-effort, never worse than the status quo. And it never
// throws past the caller: a broken stack must not cost the message itself.
//
// `parseStack` is INJECTED (defaults to core's V8-only `parseV8Stack`) rather than hardcoded, mirroring
// core's own `callSiteFrames(error, boundary, parseStack)`. `Error.captureStackTrace` exists on Firefox
// and Safari too (see the header above this function), but `error.stack` there is the SpiderMonkey/
// JavaScriptCore `fn@loc` dialect, which `parseV8Stack` does not recognize (it only matches `at ` lines)
// — so on those engines the plain V8 parser silently yields zero frames and the stack is lost. A
// platform with a multi-engine dispatching parser (e.g. the browser tier's `parseStack`) passes it in
// via `ConsoleInterceptorOptions.stackParser` to recover the stack there too.
const appendCallStack = (
  message: string,
  boundary: (...args: unknown[]) => void,
  parseStack: (stack: string) => StackFrame[],
): string => {
  try {
    const capture = (Error as { captureStackTrace?: (target: object, fn: unknown) => void })
      .captureStackTrace;
    if (typeof capture !== 'function') {
      return message;
    }
    const error = new Error();
    capture(error, boundary);
    const frames = parseStack(error.stack ?? '');
    return frames.length === 0 ? message : `${message}\n${formatStack(frames)}`;
  } catch {
    return message;
  }
};

/** The console interceptor's observable stages: 'log' fires with the captured LogEvent on each call. */
export interface ConsoleStageMap {
  log: LogEvent;
}

export interface ConsoleInterceptorOptions {
  /** console method → log level. Default: log/info→info, debug→debug, warn→warning, error→error,
   *  trace→verbose. See {@link DEFAULT_LEVELS} for why `trace` maps to `verbose`. */
  levels?: Record<string, LogLevelName>;
  /** Formats console arguments into a log message. Default: {@link formatConsoleArgs}. */
  format?: (args: readonly unknown[]) => string;
  /** Wall-clock source for the event timestamp; injectable for tests. Default Date.now. */
  now?: () => number;
  /** Parses `Error.stack` into frames for the `console.trace()` call-stack appended to the message
   *  (see {@link appendCallStack}). Default: core's {@link parseV8Stack} (V8 `at fn (loc)` dialect
   *  only). A platform whose runtimes also include Firefox/Safari should inject a dispatching parser
   *  (e.g. the browser tier's `parseStack`) so the stack is not silently dropped on those engines. */
  stackParser?: (stack: string) => StackFrame[];
}

class ConsoleInterceptor extends InterceptorBase<ConsoleStageMap> {
  readonly name = 'console';
  readonly #levels: Record<string, LogLevelName>;
  readonly #format: (args: readonly unknown[]) => string;
  readonly #now: () => number;
  readonly #stackParser: (stack: string) => StackFrame[];
  // One hook per console method: a page library may wrap any subset of them, and each is released (or left) on its own.
  readonly #hooks = new Map<string, OwnedHook<ConsoleMethod>>();
  // Re-entrancy guard: if a log subscriber (hub or stage hook) itself logs, the nested console call
  // must pass through without re-emitting (no recursion / double capture).
  #capturing = false;

  constructor(options: ConsoleInterceptorOptions = {}) {
    super();
    this.#levels = options.levels ?? DEFAULT_LEVELS;
    this.#format = options.format ?? formatConsoleArgs;
    this.#now = options.now ?? (() => Date.now());
    this.#stackParser = options.stackParser ?? parseV8Stack;
    for (const method of ObjectKeys(this.#levels)) {
      this.#hooks.set(
        method,
        new OwnedHook<ConsoleMethod>(
          () => getConsole()?.[method],
          (fn) => {
            // only reached while the console exists: attach read the method from it, and detach read our wrapper from it
            (getConsole() as ConsoleLike)[method] = fn;
          },
          (value): value is ConsoleMethod => typeof value === 'function', // a method this runtime's console lacks is skipped
        ),
      );
    }
  }

  protected onActivate(): void {
    const con = getConsole();
    if (con === undefined) {
      return;
    }
    for (const [method, level] of ObjectEntries(this.#levels)) {
      (this.#hooks.get(method) as OwnedHook<ConsoleMethod>).attach((original) =>
        this.#wrap(con, original, level, method === 'trace'),
      );
    }
    // The wrapper's call of the original is the top frame of what that method throws for the application (node's `util.inspect`
    // refusing a hostile argument): the SDK's, never the grouping location. Probed silently (no listener hears it) over a thrower.
    const quiet = (run: () => void): void => this.silently(run); // for a probe taken later, too (#922)
    quiet(() =>
      markSdkWrapper(
        (thrower) => this.#wrap(con, thrower as unknown as ConsoleMethod, 'info', false)(),
        quiet,
      ),
    );
  }

  #wrap(
    con: ConsoleLike,
    original: ConsoleMethod,
    level: LogLevelName,
    isTrace: boolean,
  ): ConsoleMethod {
    // Self-referenced below (as the `boundary` passed to appendCallStack, so captureStackTrace can
    // drop this wrapper's own frame). A `const` arrow function CAN reference itself: the binding is
    // only read the first time the function is CALLED, by which point the `const wrapped = ...`
    // initializer has long finished — so `wrapped` inside the body always resolves to the same
    // function object it is bound to. `let` is neither required nor reassigned here.
    const wrapped = (...args: unknown[]): void => {
      // Released while a page library wrapped over us (see OwnedHook): stay in its chain, format and capture nothing.
      if (!this.inert && !this.#capturing && !this.silent) {
        this.#capturing = true;
        try {
          const message = this.#format(args);
          this.emit('log', {
            timestamp: this.#now(),
            level,
            source: 'console',
            message: isTrace ? appendCallStack(message, wrapped, this.#stackParser) : message,
          });
        } catch {
          // Swallowed on purpose. This runs INSIDE the application's own `console.log` call, so
          // anything escaping here crashes code that was merely logging — and, because the passthrough
          // below sits after this block, the application also loses the line it was printing. Capture
          // is worth losing to avoid that; the reverse is not true.
          //
          // `format` is the reachable source: it is a public option a platform replaces (node passes
          // `util.format`), so it is arbitrary code. Subscriber callbacks are already isolated by the
          // emitter, and the default stringifier is total, but neither covers an injected formatter.
        } finally {
          this.#capturing = false;
        }
      }
      original.apply(con, args);
    };
    return wrapped;
  }

  protected override onDeactivate(): void {
    // Each method is restored only while our wrapper is still the installed one (a page library may have wrapped any of them).
    for (const hook of this.#hooks.values()) {
      hook.detach();
    }
  }
}

export function createConsoleInterceptor(
  options?: ConsoleInterceptorOptions,
): Interceptor<ConsoleStageMap> {
  return new ConsoleInterceptor(options);
}

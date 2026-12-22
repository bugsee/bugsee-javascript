// Rejection origins UNDER zone.js (issue #634; the proxy variant of `rejection-origin.ts` cannot run there).
//
// zone.js replaces `Promise` with `ZoneAwarePromise`, and `Zone.assertZonePatched()` (which Angular's NgZone calls) throws when
// `Promise` is anything else, so the hook can neither wrap that constructor in a Proxy nor swap it. It does not need to: when a
// ZoneAwarePromise is rejected and nothing has handled it yet, zone.js itself builds `new Error('Uncaught (in promise): ...')` AT THE
// REJECTING CALL (so that Error's stack holds the call site) and pushes it onto `Promise[Zone.__symbol__('uncaughtPromiseErrors')]`,
// an array it drains when the microtask queue empties. Pushing onto that array is the one place every unhandled `reject(x)` goes
// through, whether it came from `Promise.reject`, an executor or `withResolvers`. This hooks that array's `push` (and `shift`, below) (own properties on
// the array instance, the array's prototype is not touched), reads what zone.js already recorded, and calls the real `push`: zone.js,
// its microtask timing and its error reporting behave exactly as before, and nothing is attached to any promise.
//
// The Error's first frames are zone.js's own (its resolver). At install the hook rejects throwaway promises (through an executor, through
// the static `reject`, and through a throwing executor) from functions of its own, and learns zone.js's frame LOCATIONS (`file:line:col`;
// V8 names a frame by how it was called, so whole lines would not match) and its resolver's FILE from those stacks (the frames before the
// first one the hook's caller shares). A real stack loses every frame at a learned location and the leading run from that file. If the
// probe cannot be read the hook stays out: a call site with zone.js's frames on top would be the issue's grouping location.
//
// `shift` is patched the same way: an entry zone.js DRAINS was unhandled for good (a handled one is removed, never drained), which the
// recorder uses to decide that a framework's frames arriving with the reason are the drain loop's.
//
// Known limit: only a rejection with no handler attached at the moment of the call is seen (that is what zone.js records). A promise
// that already has a reaction when it is rejected is not.
//
// Runtime-portable: runtime globals are reached only through the injected `global`; no DOM or `node:*` types.

import {
  ArrayIsArray,
  MathMax,
  ObjectDefineProperty,
  ReflectApply,
  ReflectDeleteProperty,
  ReflectGetOwnPropertyDescriptor,
} from '@bugsee/util';

/** What zone.js stores per unhandled rejection: an `Error` that is also the record of the rejection. */
export interface ZoneUncaught {
  rejection: unknown;
  promise: unknown;
  stack?: string;
  name?: string;
  message?: string;
}

type PushFn = (this: unknown, ...items: unknown[]) => number;

export interface ZoneHookOptions {
  /** The realm that has zone.js. */
  global: object;
  /** `global.Promise`, which must be zone.js's `ZoneAwarePromise`. */
  Native: PromiseConstructor;
  /** Does one `stack` line carry a frame? */
  hasFrames: (stack: string) => boolean;
  /** Called synchronously, from inside the rejecting call, with the reason, the promise and a holder whose `stack` is read lazily. */
  onUnhandled: (reason: unknown, promise: unknown, holder: { stack?: string }) => void;
  /**
   * Called when zone.js DRAINS an entry (`shift`): the rejection survived to the end of the microtask queue with no handler, so it is
   * unhandled for good (an entry a handler was attached to meanwhile is removed by zone.js and never drained).
   */
  onDrained?: (reason: unknown, promise: unknown) => void;
  onError?: (error: unknown) => void;
  /** The current stack as a string. Default: `new Error().stack`. A test seam (an engine's stack layout). */
  currentStack?: () => string | undefined;
}

export interface ZoneHook {
  stop(): void;
}

/** The `file:line:col` / file of a stack line, V8 (`at fn (url:1:2)`, `at url:1:2`) or Firefox/Safari (`fn@url:1:2`). */
const locationOf = (line: string): string => {
  // the `zone-error` plugin appends the zone's name (` [angular]`) to every line
  const bare = line
    .trim()
    .replace(/\s\[[^\]]*\]$/, '')
    .replace(/\)$/, '');
  return bare.slice(
    MathMax(bare.lastIndexOf('('), bare.lastIndexOf('@'), bare.lastIndexOf(' ')) + 1,
  );
};
/** A line without the `zone-error` plugin's ` [zone]` suffix (no stack parser knows it). */
const plain = (line: string): string => line.replace(/\s\[[^\]]*\]$/, '');

/**
 * The function an async/await DOWNLEVEL helper puts on the stack when it calls `reject(error)` for a `throw` in an async function
 * (esbuild's `__async`, TypeScript's `__awaiter`, Babel's `asyncGeneratorStep`, and the `fulfilled` / `rejected` / `step` closures they
 * use): not the application's call. Angular's build emits them whenever zone.js is present.
 */
const ASYNC_HELPER =
  /^(?:__async|__awaiter|asyncGeneratorStep|_asyncToGenerator|fulfilled|rejected|step|_next|_throw)$/;
const functionOf = (line: string): string => {
  const v8 = /^\s*at\s+(?:async\s+)?(?:new\s+)?([^\s(]+)\s*\(/.exec(line);
  const name = v8?.[1] ?? /^([^@\s]*)@/.exec(line)?.[1] ?? '';
  return (name.split('.').pop() ?? '').replace(/[/<]+$/, '');
};

const fileOf = (line: string): string => locationOf(line).replace(/:\d+:\d+$/, '');

const isObjectLike = <T>(v: T | undefined): v is NonNullable<T> =>
  (typeof v === 'object' && v !== null) || typeof v === 'function';

export function hookZoneUncaughtRejections(options: ZoneHookOptions): ZoneHook | undefined {
  const { Native, hasFrames, onUnhandled } = options;
  const onError = options.onError ?? (() => undefined);
  const currentStack = options.currentStack ?? (() => new Error().stack);
  const zone = (options.global as { Zone?: { __symbol__?: unknown } }).Zone;
  // `Zone` is a CLASS (a function) in every zone.js
  if (!isObjectLike(zone) || typeof zone.__symbol__ !== 'function') return undefined;
  // zone.js's own `__symbol__` knows a `__Zone_symbol_prefix` the application configured.
  const key = ReflectApply(zone.__symbol__ as (name: string) => unknown, zone, [
    'uncaughtPromiseErrors',
  ]);
  if (typeof key !== 'string') return undefined;
  const list = (Native as unknown as Record<string, unknown>)[key];
  if (!ArrayIsArray(list)) return undefined;

  const original = (list as unknown as { push: PushFn }).push;
  let active = true;
  let probing = true;
  let probeStack: string | undefined;
  const PROBE = {};
  // V8 names a frame by how it was called (`reject`, `Object.reject`, `Def.r`): the same location reads differently by caller, so
  // zone.js's frames are matched by LOCATION (`file:line:col`), not by their whole line.
  const zoneLocations = new Set<string>();
  // The files zone.js's resolver lives in: a stack's leading run from them is zone.js's own drain, not an application's call (a `throw`
  // in a `then` callback, a derived chain link); a stack with nothing left is no call site.
  const zoneFiles = new Set<string>();

  const frameLines = (text: string): string[] =>
    text
      .split('\n')
      .map(plain)
      .filter((l) => hasFrames(l));
  // V8 puts `Name: message` (several lines when the message has them) in front of the frames; the reason's own text is in the message.
  const withoutHeader = (error: ZoneUncaught, stack: string): string => {
    const header = `${String(error.name)}: ${String(error.message)}`;
    return stack.startsWith(header) ? stack.slice(header.length) : stack;
  };
  // Zone.js's own files, and what the engine itself shows (Node's `processTicksAndRejections`): neither is an application's call
  const isZoneSide = (file: string): boolean => zoneFiles.has(file) || file.startsWith('node:');

  const callSite = (error: ZoneUncaught): string => {
    const stack = error.stack;
    if (typeof stack !== 'string') return '';
    const lines = withoutHeader(error, stack).split('\n').map(plain);
    let at = 0;
    while (at < lines.length && !hasFrames(lines[at] as string)) at++; // whatever is left of the header
    // zone.js's frames anywhere (its constructor sits BETWEEN an executor and its caller), not only on top
    // ...and the LEADING run from zone.js's own file(s): the resolver however it was reached (a derived chain link in Firefox reaches it
    // through the drain loop first, then the application's frames of the async stack)
    // ...and the async/await helper that called `reject` for a `throw` in an async function, then zone.js's drain below it
    for (;;) {
      const line = lines[at] as string | undefined;
      if (line === undefined) break;
      if (isZoneSide(fileOf(line)) || ASYNC_HELPER.test(functionOf(line))) at++;
      else break;
    }
    const kept = lines.slice(at).filter((line) => !zoneLocations.has(locationOf(line)));
    return kept.join('\n');
  };

  const holderOf = (error: ZoneUncaught): { stack?: string } => {
    let pending: ZoneUncaught | undefined = error;
    let text: string | undefined;
    const holder: { stack?: string } = {};
    ObjectDefineProperty(holder, 'stack', {
      configurable: true,
      get: () => {
        if (pending !== undefined) {
          const taken = pending;
          pending = undefined; // the Error also holds the promise, the zone and the task: let go of them
          try {
            text = callSite(taken);
          } catch {
            text = undefined;
          }
        }
        return text;
      },
    });
    return holder;
  };

  const push: PushFn = function push(this: unknown, ...items: unknown[]): number {
    if (active) {
      if (
        probing &&
        items.length === 1 &&
        (items[0] as ZoneUncaught | undefined)?.rejection === PROBE
      ) {
        probeStack = withoutHeader(
          items[0] as ZoneUncaught,
          (items[0] as ZoneUncaught).stack ?? '',
        );
        return (this as unknown[]).length; // the probe is never queued: zone.js must not report it
      }
      try {
        for (const item of items) {
          const error = item as ZoneUncaught;
          onUnhandled(error.rejection, error.promise, holderOf(error));
        }
      } catch (error) {
        onError(error);
      }
    }
    return ReflectApply(original, this, items) as number;
  };

  // Gives the list an own `method` that calls `wrapper` and then (or instead) the real one; returns how to take it back.
  const patchList = (name: 'push' | 'shift', wrapper: PushFn): (() => void) => {
    const before = ReflectGetOwnPropertyDescriptor(list, name);
    ObjectDefineProperty(list, name, {
      value: wrapper,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    return () => {
      if ((list as unknown as Record<string, unknown>)[name] !== wrapper) return; // another patcher chained over ours: leave it
      if (before !== undefined) ObjectDefineProperty(list, name, before);
      else ReflectDeleteProperty(list, name);
    };
  };
  const restorePush = patchList('push', push);
  const originalShift = (list as unknown as { shift: PushFn }).shift;
  const restoreShift = patchList('shift', function shift(this: unknown, ...args: unknown[]) {
    const entry = ReflectApply(originalShift, this, args) as unknown as ZoneUncaught | undefined;
    if (active && options.onDrained !== undefined && entry !== undefined) {
      try {
        options.onDrained(entry.rejection, entry.promise);
      } catch (error) {
        onError(error);
      }
    }
    return entry as never;
  } as unknown as PushFn);
  const restore = (): void => {
    restorePush();
    restoreShift();
  };

  // Learn which locations are zone.js's: the same rejection through an executor and through the static `reject`, from named functions
  // here, so each stack is zone.js's frames, then ours, then the caller's.
  const learn = (raise: () => void): boolean => {
    const outer = currentStack();
    probeStack = undefined;
    raise();
    const inner = probeStack as string | undefined;
    if (typeof outer !== 'string' || inner === undefined) return false;
    const innerFrames = frameLines(inner);
    // the first frame is this function; the next one that is also in the inner stack is where ours ends and the caller's begins
    for (const line of frameLines(outer).slice(1)) {
      const at = innerFrames.indexOf(line);
      if (at > 0) {
        for (const own of innerFrames.slice(0, at)) zoneLocations.add(locationOf(own));
        // zone.js's resolver is the TOP frame; its file counts, unless the SDK shares it (one bundle: locations only)
        const top = fileOf(innerFrames[0] as string);
        if (top !== fileOf(frameLines(outer)[0] as string)) zoneFiles.add(top);
        return true;
      }
    }
    return false;
  };

  try {
    const fromExecutor = learn(function probeExecutor() {
      void new Native((_resolve, reject) => reject(PROBE));
    });
    const fromStatic = learn(function probeStatic() {
      void Native.reject(PROBE);
    });
    // zone.js's catch path of a throwing executor is a third frame layout; learned when it can be, never required
    learn(function probeThrow() {
      void new Native(() => {
        throw PROBE;
      });
    });
    probing = false;
    if (fromExecutor && fromStatic && zoneLocations.size > 0) {
      return {
        stop() {
          active = false;
          restore();
        },
      };
    }
  } catch (error) {
    onError(error);
  }
  probing = false;
  active = false;
  restore();
  return undefined;
}

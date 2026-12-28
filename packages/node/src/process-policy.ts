// The SDK must not change how the host process lives and dies.
//
// Two Node semantics drive everything here:
//
//  • Merely REGISTERING an `unhandledRejection` listener disables Node's default disposition, which since
//    Node 15 is to throw and exit 1. A passive listener therefore turns a crashing service into one that
//    keeps running and reports exit 0 — supervisors, CI and health checks all read success
//    (reproduced on Node v24).
//  • Registering an `uncaughtException` listener suppresses Node's default handler, which prints the error
//    and stack to stderr. Nothing re-printed it, so operators lost the first artifact they reach for.
//
// A supervisor cannot tell "the SDK is installed" from "the app is healthy", so the SDK has to reproduce
// what would have happened without it.
import { describeThrown, isErrorLike, stackOf } from '@bugsee/core';

import { NumberParseInt, ObjectHasOwn } from '@bugsee/util';

/**
 * The process listeners Bugsee itself installed.
 *
 * Needed to answer "does the HOST also handle this event?". Node offers only a total count, and Bugsee
 * installs more than one listener of its own (a detection provider that reports, plus launch's policy), so
 * a raw count cannot distinguish the host's handler from ours. Identity can. A WeakSet keeps this from
 * retaining handlers after a client is stopped and collected.
 */
const OWN_HANDLERS = new WeakSet<object>();

/** Any process-like object. Deliberately not a structural interface with only an optional `listeners`
 *  method: TypeScript's weak-type check then rejects `NodeRuntime`, which has no property in common with it.
 *  The method is probed for at runtime instead — and the type is declared here rather than imported from
 *  `detection-providers`, which imports THIS module (a type-only import is still a module cycle). */
export type ListenerSource = object;

/** Record a listener as Bugsee's own, so {@link foreignListenerCount} does not mistake it for the host's. */
export function markOwnHandler<T extends (...args: never[]) => unknown>(handler: T): T {
  OWN_HANDLERS.add(handler);
  return handler;
}

/** `node:domain` adds this one of its own whenever anyone listens for `uncaughtException` (so, for Bugsee's listener too). */
function isRuntimes(listener: object): boolean {
  return (listener as { name?: unknown }).name === 'domainUncaughtExceptionClear';
}

/**
 * How many listeners for `event` belong to the HOST rather than to Bugsee.
 *
 * Returns 0 when the runtime cannot enumerate listeners (an injected test double, or a non-Node
 * process-like). That is the conservative answer: it means "the host has no handler of its own", so the SDK
 * reproduces Node's default disposition — which is what it would have done before this existed.
 */
export function foreignListenerCount(proc: ListenerSource, event: string): number {
  const listeners = (proc as { listeners?: (event: string) => unknown[] }).listeners;
  if (typeof listeners !== 'function') {
    return 0;
  }
  let foreign = 0;
  for (const listener of listeners.call(proc, event)) {
    if (typeof listener === 'function' && !OWN_HANDLERS.has(listener) && !isRuntimes(listener)) {
      foreign += 1;
    }
  }
  return foreign;
}

/** The live foreign count, 0 when the listeners cannot be read (a hostile `listeners`): never a throw inside an emit. */
function foreignCountGuarded(proc: ListenerSource, event: string): number {
  try {
    return foreignListenerCount(proc, event);
  } catch {
    return 0;
  }
}

type Listener = (...args: unknown[]) => void;
interface ListenerApi {
  on(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
  prependListener(event: string, listener: Listener): unknown;
  listeners(event: string): unknown[];
}
interface Sentinel {
  readonly listener: Listener;
  holders: number;
  /** The foreign count the sentinel read at the start of the latest emit (it runs FIRST); unset before the first emit. */
  before: number | undefined;
}
interface Recorder {
  readonly sentinels: Map<string, Sentinel>;
  readonly onNewListener: Listener;
}
const RECORDERS = new WeakMap<object, Recorder>();

/** Put `sentinel` back at the front of `event`'s listeners when something was prepended before it. Never throws. */
function keepFirst(api: ListenerApi, event: string, sentinel: Sentinel): void {
  try {
    const list = api.listeners(event);
    // already first, or released / dropped meanwhile (no longer listening): nothing to move
    if (list[0] === sentinel.listener || !list.includes(sentinel.listener)) return;
    api.off(event, sentinel.listener);
    api.prependListener(event, sentinel.listener);
  } catch {
    // a hostile process: the sentinel stays where it is
  }
}

/**
 * Start recording, for each emit of `event` on `proc`, how many FOREIGN listeners (the host's, not Bugsee's) existed when the emit
 * began. Round 23: the policy read that count INSIDE Bugsee's own handler, and a host listener added with `once` / `prependOnceListener`
 * has run and removed itself by then — Bugsee counted none, re-raised a SIGTERM the host was shutting down gracefully on, and exited 1
 * on an exception or a rejection the host had handled. Wrapping `process.emit` cannot see it: node binds a signal's emit when the
 * signal's first listener is added (before launch, the host's), and Bun dispatches its process events natively. So a Bugsee-owned
 * SENTINEL listener is kept FIRST in line (prepended; put back in front, a microtask later, of a listener prepended after it): it reads
 * the foreign count before any other listener runs (except one prepended in the same synchronous turn as the emit: see the limit
 * below). Install it only next to a Bugsee handler of the same event — a listener suppresses node's default for the event, which the
 * Bugsee handler reproduces (and {@link releaseSignalToDefault} drops the sentinel when the last Bugsee handler of a signal leaves,
 * before re-raising or on standing down). One sentinel per event and process, shared by every holder; the returned release
 * (idempotent) removes it with the last.
 * Never throws: a process-like that cannot prepend records nothing, and {@link foreignListenersBeforeEmit} then answers the live count.
 */
export function recordForeignListeners(proc: ListenerSource, event: string): () => void {
  const api = proc as Partial<ListenerApi>;
  if (
    typeof api.on !== 'function' ||
    typeof api.off !== 'function' ||
    typeof api.prependListener !== 'function' ||
    typeof api.listeners !== 'function'
  ) {
    return () => undefined;
  }
  const full = api as ListenerApi;
  let recorder = RECORDERS.get(proc);
  let sentinel = recorder?.sentinels.get(event);
  try {
    if (recorder === undefined) {
      const sentinels = new Map<string, Sentinel>();
      const created: Recorder = {
        sentinels,
        onNewListener: markOwnHandler((name: unknown) => {
          const entry = typeof name === 'string' ? sentinels.get(name) : undefined;
          if (entry === undefined) return; // (the sentinel's own re-add finds itself first: keepFirst then does nothing)
          // `newListener` fires BEFORE the add, so the sentinel can only be put back once the listener is in: a microtask later. A
          // real SIGNAL is never delivered in between (node and Bun dispatch it from the event loop). But an exception thrown, or a
          // `process.emit` made, in the SAME synchronous turn as a `prependOnceListener` reaches that listener first: it runs and
          // removes itself before the sentinel reads, the record says "no host handler", and the SDK keeps node's outcome (exit 1, the
          // re-raised signal). A RECORDED LIMIT (round 24): keeping the sentinel first synchronously means wrapping
          // `process.prependListener`, which an app can see (an own property on process, no longer the EventEmitter method, and
          // `EventEmitter.prototype.prependListener.call(process, …)` bypasses it on node).
          queueMicrotask(() => keepFirst(full, name as string, entry));
        }),
      };
      full.on('newListener', created.onNewListener);
      recorder = created;
      RECORDERS.set(proc, recorder);
    }
    if (sentinel === undefined) {
      const entry: Sentinel = {
        holders: 0,
        before: undefined,
        listener: markOwnHandler(() => {
          entry.before = foreignCountGuarded(proc, event);
        }),
      };
      recorder.sentinels.set(event, entry);
      full.prependListener(event, entry.listener);
      sentinel = entry;
    }
  } catch {
    return () => undefined; // the process refuses the listener: nothing recorded
  }
  sentinel.holders += 1;
  const held = { recorder, sentinel };
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.sentinel.holders -= 1;
    if (held.sentinel.holders > 0) return;
    try {
      if (held.recorder.sentinels.get(event) === held.sentinel)
        held.recorder.sentinels.delete(event);
      full.off(event, held.sentinel.listener);
      retireIfEmpty(proc, held.recorder);
    } catch {
      // a process that refuses the removal keeps a sentinel that only records
    }
  };
}

/**
 * Stop watching `newListener` once `recorder` records no event. Only the CURRENT recorder of `proc`: a sentinel dropped earlier
 * (re-raise, stand-down) can be released by its holders after a newer record began, and must not retire that one. May throw (`off`).
 */
function retireIfEmpty(proc: ListenerSource, recorder: Recorder): void {
  if (recorder.sentinels.size > 0 || RECORDERS.get(proc) !== recorder) return;
  RECORDERS.delete(proc);
  (proc as ListenerApi).off('newListener', recorder.onNewListener);
}

/**
 * Drop `event`'s sentinel NOW (every holder's). Called by {@link releaseSignalToDefault} when the last Bugsee handler of the signal
 * leaves: right before a re-raise (a sentinel still listening would swallow it), and — round 24 — when it stands down, since a sentinel
 * left as the only listener swallowed the NEXT signal. A later record installs a fresh one.
 */
function dropSentinel(proc: ListenerSource, event: string): void {
  const recorder = RECORDERS.get(proc);
  const sentinel = recorder?.sentinels.get(event);
  if (recorder === undefined || sentinel === undefined) return;
  recorder.sentinels.delete(event);
  try {
    (proc as ListenerApi).off(event, sentinel.listener);
    retireIfEmpty(proc, recorder);
  } catch {
    // nothing more to do
  }
}

/**
 * The FOREIGN listeners for `event` that existed when the latest emit of it began (read by its first-in-line sentinel); with no record
 * (not recorded, no emit yet, or the process cannot carry a sentinel), the live count.
 */
export function foreignListenersBeforeEmit(proc: ListenerSource, event: string): number {
  return RECORDERS.get(proc)?.sentinels.get(event)?.before ?? foreignCountGuarded(proc, event);
}

/**
 * How an unhandled promise rejection is disposed of.
 *
 * - `preserve` (DEFAULT) — capture it, then reproduce Node's own outcome: print to stderr and exit 1. The
 *   only setting consistent with Bugsee's binding rule that the SDK never alters host behaviour. "Node's
 *   own outcome" is READ, not assumed: under a host-set `--unhandled-rejections=warn|none` (via argv or
 *   NODE_OPTIONS) Node keeps the process alive, and so does this — see {@link nodeTerminatesOnRejection}.
 * - `warn` — capture it and print, but keep the process alive. This is Sentry's default; it is a real
 *   behaviour change versus an uninstrumented process, so it is opt-in here rather than the default.
 * - `none` — do not capture rejections at all. Node's untouched default applies, since no listener exists.
 *   NOTE the combination `exitOnUncaught:false` + `none`: it reads like "never end my process", but no
 *   listener is installed, so Node's own default still terminates it — and Bugsee reports nothing about
 *   the one thing that killed it. `'warn'` is the setting that means "stay alive AND tell me".
 *
 * This setting is the SOLE authority for the rejection path. `exitOnUncaught` is named for uncaught
 * exceptions and no longer gates rejections: composing the two let an exception option silently downgrade
 * `preserve` to `warn`, which is the behaviour change `preserve` exists to prevent.
 */
export type UnhandledRejectionMode = 'preserve' | 'warn' | 'none';

const REJECTION_MODES: readonly string[] = ['preserve', 'warn', 'none'];

// Never throws: JSON.stringify fails on BigInt, cycles, a revoked Proxy or a throwing toJSON. Only strings are echoed.
const describeRejectionValue = (raw: unknown): string =>
  typeof raw === 'string'
    ? JSON.stringify(raw)
    : `a value of type ${raw === null ? 'null' : typeof raw}`;

/**
 * Settle the `unhandledRejections` option. An unset value is the default (`preserve`); a value outside
 * {@link UnhandledRejectionMode} (`'strict'` is Node's own CLI flag value, not an SDK mode) is NOT silently
 * accepted: it is reported once through `onError` and the safe default `preserve` applies.
 */
export function resolveUnhandledRejectionMode(
  raw: unknown,
  onError: ((error: unknown) => void) | undefined,
): UnhandledRejectionMode {
  if (raw === undefined) {
    return 'preserve';
  }
  if (typeof raw === 'string' && REJECTION_MODES.includes(raw)) {
    return raw as UnhandledRejectionMode;
  }
  onError?.(
    new Error(
      `Bugsee: invalid unhandledRejections option ${describeRejectionValue(raw)}; expected 'preserve' | 'warn' | 'none'. Using 'preserve'.`,
    ),
  );
  return 'preserve';
}

/** The parts of a process that decide what the runtime does with an unhandled rejection. */
export interface RejectionRuntime {
  execArgv?: readonly string[];
  env?: Record<string, string | undefined>;
  versions?: Record<string, string | undefined>;
  /** Electron's process kind: `browser` is the main process, `utility` a utility process. */
  type?: string;
}

/** An Electron main process survives a rejection whatever the flag says (measured on Electron 33 and 45). */
const isElectronMain = (source: RejectionRuntime): boolean =>
  source.type === 'browser' && source.versions?.electron !== undefined;

/**
 * Does a utility process of Electron `major.minor` (below 37) read NODE_OPTIONS? Measured on the real binaries (2026-12-29,
 * macOS arm64), with `NODE_OPTIONS=--unhandled-rejections=warn`:
 *
 * | Electron | not read         | read                   |
 * |----------|------------------|------------------------|
 * | up to 33 | 30.5.1, 33.4.11  |                        |
 * | 34       | 34.0.0, 34.3.4   | 34.4.0, 34.5.8         |
 * | 35       | 35.0.0, 35.0.3   | 35.1.0, 35.7.5         |
 * | 36       |                  | 36.0.0, 36.9.5         |
 */
function utilityReadsNodeOptions(major: number, minor: number): boolean {
  return major === 36 || (major === 35 && minor >= 1) || (major === 34 && minor >= 4);
}

/**
 * The host's `--unhandled-rejections` value. The flag arrives two ways and Node reads BOTH: `execArgv` when passed on the command
 * line, and `NODE_OPTIONS` when set in the environment (not reflected into `execArgv`); the command line wins. Bun reads only its
 * argv. Either takes `=value` or the value as the next argument, and Node also takes underscores in the name (Bun does not).
 *
 * An Electron utility process never reads its argv for it. Since Electron 37 it sets `warn-with-error-code` itself, natively,
 * after Node has read its flags (electron/electron c0e180758b, `shell/services/node/node_service.cc`). Before that, some versions
 * read NODE_OPTIONS ({@link utilityReadsNodeOptions}). Nothing in JavaScript shows any of this,
 * so it goes by the version, and a future Electron could change it. A version that cannot be read counts as a new one: better not
 * to end a process we are not sure about.
 */
function rejectionFlag(source: RejectionRuntime): string | undefined {
  const utility = source.type === 'utility';
  const [major = Number.NaN, minor = 0] = (utility ? (source.versions?.electron ?? '') : '')
    .split('.')
    .map((part) => NumberParseInt(part, 10));
  if (utility && !(major < 37)) return 'warn-with-error-code';
  const bun = source.versions?.bun !== undefined;
  const envUnread = bun || (utility && !utilityReadsNodeOptions(major, minor));
  const fromEnv = envUnread ? [] : (source.env?.NODE_OPTIONS ?? '').split(/\s+/);
  const flags = [...fromEnv, ...(utility ? [] : (source.execArgv ?? []))];
  const name = bun ? /^--unhandled-rejections(?:=(.*))?$/ : /^--unhandled[-_]rejections(?:=(.*))?$/;
  // The LAST occurrence wins, matching Node's own precedence for a repeated flag.
  let mode: string | undefined;
  for (let i = 0; i < flags.length; i += 1) {
    const match = name.exec(flags[i] as string);
    if (match !== null) {
      mode = match[1] ?? flags[i + 1] ?? mode;
    }
  }
  return mode;
}

/**
 * Would the runtime ITSELF have terminated this process on an unhandled rejection?
 *
 * `preserve` means "reproduce the runtime's own outcome", so it has to ask what that outcome actually is rather
 * than assume the default. A host can set `--unhandled-rejections=warn|none|warn-with-error-code` and keep
 * its process alive; under those flags `preserve` was calling `process.exit(1)` and killing a process Node
 * would have kept running — the exact inversion of the bug `preserve` exists to prevent. An Electron main process
 * keeps running by default, and so does a utility process since Electron 37.
 */
export function nodeTerminatesOnRejection(source: RejectionRuntime): boolean {
  if (isElectronMain(source)) {
    return false;
  }
  const mode = rejectionFlag(source);
  // Only the three modes that keep the process alive suppress the exit. Anything else — unset, `throw`,
  // `strict`, or a value we do not recognise — falls back to Node's default, which terminates. Node itself
  // refuses to boot on an unrecognised value, so that branch is unreachable in practice; defaulting it to
  // "terminates" keeps a future Node mode from silently turning `preserve` into `warn`.
  return mode !== 'warn' && mode !== 'none' && mode !== 'warn-with-error-code';
}

/**
 * Does the runtime raise a rejection nobody listens for as an `uncaughtException`, so that a host's listener for THAT handles it?
 * Node does by default (and under `throw` / `strict`); Bun only when the flag says so.
 */
export function rejectionRaisesUncaught(source: RejectionRuntime): boolean {
  if (source.versions?.bun === undefined) {
    return nodeTerminatesOnRejection(source);
  }
  const mode = rejectionFlag(source);
  return mode === 'throw' || mode === 'strict';
}

/** Under `strict` the runtime raises the rejection as an uncaughtException itself, even with a rejection listener installed. */
export function rejectionIsStrict(source: RejectionRuntime): boolean {
  return rejectionFlag(source) === 'strict';
}

/**
 * `reason` as the runtime raises an unhandled rejection to `uncaughtException`: itself when it carries its own stack, else wrapped
 * in an `ERR_UNHANDLED_REJECTION` error. Never throws.
 */
export function rejectionAsRaised(reason: unknown): unknown {
  let shown: string;
  try {
    const isObject = typeof reason === 'object' && reason !== null;
    if (isObject && ObjectHasOwn(reason, 'stack')) return reason;
    shown = isObject && !(reason instanceof Error) ? '#<Object>' : String(reason);
  } catch {
    shown = '#<Object>';
  }
  const error = new Error(
    'This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise ' +
      `which was not handled with .catch(). The promise rejected with the reason "${shown}".`,
  );
  return Object.assign(error, {
    name: 'UnhandledPromiseRejection',
    code: 'ERR_UNHANDLED_REJECTION',
  });
}

/**
 * Does the runtime set exit code 1 on a rejection it survives? `warn-with-error-code` does, and an Electron main process under every
 * flag, but only while the event has no listener — so with ours installed the SDK has to set it.
 */
export function rejectionSetsExitCode(source: RejectionRuntime): boolean {
  return isElectronMain(source) || rejectionFlag(source) === 'warn-with-error-code';
}

function stringOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return describeThrown(value);
  }
}

/** Print what Node would have printed, so the crash artifact survives the SDK suppressing the default. */
export function printFatal(label: string, value: unknown, write: (text: string) => void): void {
  // Runs inside the SDK's own uncaughtException/unhandledRejection listener, where a throw is FATAL (exit 7, no upload, the real reason
  // never printed): whatever was thrown (a null-prototype object, a revoked proxy, a throwing toString/stack) has to print.
  const detail = isErrorLike(value) ? (stackOf(value) ?? describeThrown(value)) : stringOf(value);
  write(`${label} ${detail}\n`);
}

/**
 * Hand a termination signal back to Node's default disposition after Bugsee observed it.
 *
 * Registering ANY listener for SIGTERM/SIGINT/SIGHUP suppresses the default — the process no longer dies.
 * So every Bugsee signal listener has to restore it, and the rule has to hold when SEVERAL are installed
 * (the system-event source observes signals; the flush hook writes buffers out) and when the HOST installed
 * one too.
 *
 * One rule covers all three cases: **remove yourself, then re-raise only if NO listener remains.**
 *
 *  - Bugsee alone → the last of ours to run finds an empty list and re-raises; the default kills the process
 *    with the right code (143 for SIGTERM). Because it is the LAST one, every other Bugsee handler — the
 *    flush included — has already finished.
 *  - Several Bugsee handlers → all but the last see a non-empty list and stand down. Exactly one re-raise.
 *  - The host has its own handler → a listener always remains, so Bugsee never re-raises. The host
 *    suppressed the default itself and owns the shutdown; killing its process because Bugsee is installed
 *    would be the defect in another costume.
 *
 * Supersedes the earlier `listenerCount(signal) === 1` gate, which read "sole handler" from a RAW count and
 * therefore stopped re-raising — hanging the process — as soon as Bugsee installed a second listener.
 *
 * Returns whether the signal was re-raised (so callers can assert the disposition, not just the flush).
 */
export function releaseSignalToDefault(
  proc: ListenerSource,
  signal: string,
  handler: (...args: never[]) => unknown,
): boolean {
  const p = proc as {
    off?: (event: string, listener: (...args: never[]) => unknown) => unknown;
    listeners?: (event: string) => unknown[];
    kill?: (pid: number, signal: string) => unknown;
    pid?: number;
  };
  p.off?.(signal, handler);
  // No `listeners` to consult (an injected double, or a non-Node process-like) → stand down. Re-raising
  // blind could kill a process whose host handler we simply cannot see.
  if (typeof p.listeners !== 'function') {
    return false;
  }
  // The recording sentinel (round 23) is not a handler: it never counts as one that remains.
  const sentinel = RECORDERS.get(proc)?.sentinels.get(signal)?.listener;
  const remaining = p.listeners.call(p, signal).filter((listener) => listener !== sentinel);
  // Round 23: a host listener that ran in THIS emit and removed itself (`once`, `prependOnceListener`) is gone from the list above, but
  // the host handled the signal: decided from the listeners present when the emit began, never re-raised. Read BEFORE the sentinel can
  // be dropped below: its record is the only witness of that listener.
  const hostHandles = remaining.length > 0 || foreignListenersBeforeEmit(proc, signal) > 0;
  // Round 24: the last Bugsee handler of this signal is leaving, so the sentinel leaves with it, re-raise or not. Left behind as the
  // only listener, it swallowed the NEXT signal: an app's "Ctrl-C again to force quit" or an orchestrator's repeated SIGTERM no longer
  // ended a process whose once handler had handled the first.
  if (!remaining.some((listener) => OWN_HANDLERS.has(listener as object))) {
    dropSentinel(proc, signal);
  }
  if (hostHandles) {
    return false;
  }
  // Both are required, and neither is defaulted: `kill(0, sig)` signals the whole PROCESS GROUP on POSIX,
  // so a missing pid must mean "do nothing", never "guess".
  if (typeof p.kill !== 'function' || typeof p.pid !== 'number') {
    return false;
  }
  p.kill.call(p, p.pid, signal);
  return true;
}

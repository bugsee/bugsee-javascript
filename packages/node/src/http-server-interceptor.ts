import http from 'node:http';
import https from 'node:https';
import type { BugseeClient } from '@bugsee/core';
import {
  ArrayIsArray,
  ObjectDefineProperty,
  ObjectEntries,
  ObjectHasOwn,
  ObjectKeys,
  ReflectApply,
} from '@bugsee/util';
import {
  runServerRequest,
  type ServerInstrumentOptions,
  type ServerRequestSpan,
  type TraceResponseConfig,
} from './server-instrument';

// Incoming-server auto-instrumentation for node:http. Patches `http.Server.prototype.emit` AND `https.Server.prototype.emit` (https
// inherits emit via the tls/net chain, NOT via http.Server.prototype, so each is patched separately) to
// bracket the `'request'` event: it opens the per-request context + an http.server transaction via the
// shared `runServerRequest` core (run-scoped), wires finish on the response, and passes the dispatch
// straight through. It is the OPT-IN, INSTALL-DRIVEN companion to the outbound node:http capture source —
// a server patch has no "subscriber", so it is NOT an InterceptorBase and is driven by explicit
// install()/uninstall() (launch/stop). Restores the prototype by DELETE (the original `emit` is
// inherited from EventEmitter.prototype, so reassigning would leave a residual own-property that alters the
// prototype shape — "interceptors must not alter app behavior"). Self-isolates the SDK's own inbound
// traffic (x-bugsee-internal). Captures NO handled errors (a framework swallows them before node:http) and
// NO headers/bodies — context + APM only.

type EmitFn = (this: unknown, event: string | symbol, ...args: unknown[]) => boolean;
interface ProtoWithEmit {
  emit: EmitFn;
}
interface ServerCtor {
  prototype: ProtoWithEmit;
}
/** The node http/https modules to patch — the real ones by default, fakes in tests. */
export interface HttpServerTarget {
  http: { Server: ServerCtor };
  https: { Server: ServerCtor };
}

type IncomingHeaders = Record<string, string | string[] | undefined>;
interface ServerRequestLike {
  method?: string;
  url?: string;
  headers: IncomingHeaders;
}
interface ServerResponseLike {
  statusCode: number;
  /** True once the response has been fully written — distinguishes a normal close from a client abort. */
  writableFinished: boolean;
  /** True once the status line + headers have flushed — after this, setHeader is a no-op / throws. */
  headersSent: boolean;
  setHeader(name: string, value: string | string[]): void;
  /** Present on a real `ServerResponse`; read so an app-set list header is appended to, never replaced. */
  getHeader?(name: string): unknown;
  getHeaderNames?(): string[];
  /** Present on a real `ServerResponse`; wrapped once so the return headers join the head as it is written. */
  writeHead?: (...args: unknown[]) => unknown;
  once(event: string, listener: () => void): unknown;
}

export interface HttpServerInterceptorOptions {
  /** The http/https modules to patch (their `Server.prototype.emit`). Default the real node modules. */
  target?: HttpServerTarget;
  /** Resolve the active client; forwarded to runServerRequest. Default the process-singleton carrier client. */
  getClient?: () => BugseeClient | undefined;
  /** Mint a context id; forwarded. Default a portable random id. */
  newContextId?: () => string;
  /** Skip instrumenting a request (self-isolation). Default: the inbound `x-bugsee-internal` header. */
  isInternal?: (headers: IncomingHeaders) => boolean;
  /** BE→FE return headers (traceresponse / Server-Timing), `serverTiming`/`traceresponse` default ON (#573), `false` opts out; forwarded to the core. */
  traceResponse?: TraceResponseConfig | false;
}

/** Comma-list response headers: an entry the app already set must coexist with ours, never be replaced.
 * (`traceresponse` is a singleton: set only when the app has not set one.) */
const LIST_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'Server-Timing',
  'Timing-Allow-Origin',
  'Access-Control-Expose-Headers',
]);

/** `value` added to whatever the app already set under `name`: a string/number becomes ONE joined comma-list
 * string (so `res.getHeader()` keeps returning a string, as without the SDK), an array stays an array. */
const withExisting = (res: ServerResponseLike, name: string, value: string): string | string[] => {
  const existing = res.getHeader?.(name);
  if (typeof existing === 'string' && existing !== '') {
    return `${existing}, ${value}`;
  }
  if (ArrayIsArray(existing) && existing.length > 0) {
    return [...existing.map(String), value];
  }
  if (typeof existing === 'number') {
    return `${existing}, ${value}`;
  }
  return value;
};

/** Set the return headers through node's progressive-header API (`setHeader`), keeping an app list header. */
const setProgressive = (res: ServerResponseLike, headers: Record<string, string>): void => {
  for (const [name, value] of ObjectEntries(headers)) {
    if (LIST_RESPONSE_HEADERS.has(name)) {
      res.setHeader(name, withExisting(res, name, value));
    } else if (res.getHeader?.(name) === undefined) {
      // a singleton (`traceresponse`) the app already set (e.g. forwarded from upstream) stays the app's
      res.setHeader(name, value);
    }
  }
};

/** The lower-cased header names inside a `writeHead` headers argument (object, flat array or array of pairs). */
const namesInHeadersArg = (given: object): Set<string> => {
  if (!ArrayIsArray(given)) {
    return new Set(ObjectKeys(given).map((key) => key.toLowerCase()));
  }
  const pairs = given.length > 0 && ArrayIsArray(given[0]);
  return new Set(
    pairs
      ? given.map((pair) => String((pair as unknown[])[0]).toLowerCase())
      : given.filter((_, i) => i % 2 === 0).map((name) => String(name).toLowerCase()),
  );
};

const asObject = (v: unknown): object | undefined =>
  typeof v === 'object' && v !== null ? v : undefined;

/** An app list-header value with ours added: a comma list, so one joined value (an array stays an array). */
const combineListValue = (existing: unknown, ours: string): unknown => {
  const plain = (v: unknown): v is string | number =>
    typeof v === 'string' || typeof v === 'number';
  if (plain(existing)) {
    return `${existing}, ${ours}`;
  }
  if (ArrayIsArray(existing) && existing.every(plain)) {
    return [...existing.map(String), ours];
  }
  return existing; // a value node itself rejects (undefined, an object): left for node to throw on, as without the SDK
};

/** Index of the LAST entry named `name` (case-insensitive) in a flat array (the name slot) or an array of pairs. */
const lastEntryOf = (entries: unknown[], name: string, pairs: boolean): number => {
  const wanted = name.toLowerCase();
  let at = -1;
  for (let i = 0; i < entries.length; i += pairs ? 1 : 2) {
    const entryName = pairs ? (entries[i] as unknown[])[0] : entries[i];
    if (String(entryName).toLowerCase() === wanted) {
      at = i;
    }
  }
  return at;
};

/**
 * The `writeHead(status, [statusMessage], headers)` arguments with the return headers folded into the
 * HEADERS ARGUMENT, for a response the app has set no progressive header on. Calling `setHeader` first would
 * make node take its slow merge path for the app's `headers` argument, which is not equivalent: a repeated
 * name in a flat array keeps only the last value on Node 18/20 (cookies lost), an array-of-pairs throws, and
 * two spellings of one name collapse. The app's argument is copied, never mutated; an app entry of the same
 * name (case-insensitive) is kept: a list header has ours merged into the app's last entry (one comma list,
 * so it survives node 18/20 applying an array argument with `setHeader` per entry), the `traceresponse`
 * singleton is left as the app set it.
 */
const foldIntoHeadersArg = (
  args: unknown[],
  index: number,
  headers: Record<string, string>,
): unknown[] => {
  const given = args[index] as object;
  const next = [...args];
  if (ArrayIsArray(given)) {
    const copy: unknown[] = [...given];
    const pairs = given.length > 0 && ArrayIsArray(given[0]);
    const present = namesInHeadersArg(given);
    for (const [name, value] of ObjectEntries(headers)) {
      if (present.has(name.toLowerCase())) {
        if (LIST_RESPONSE_HEADERS.has(name)) {
          // Merge into the app's LAST entry instead of adding a same-named one: node 18/20 apply an array
          // argument with one `setHeader` per entry once progressive headers exist, so a later same-named
          // entry of ours would REPLACE the app's.
          const at = lastEntryOf(copy, name, pairs);
          if (pairs) {
            const pair = [...(copy[at] as unknown[])];
            pair[1] = combineListValue(pair[1], value);
            copy[at] = pair;
          } else {
            copy[at + 1] = combineListValue(copy[at + 1], value);
          }
        }
        continue; // an app singleton (`traceresponse`) stays as the app set it
      }
      if (pairs) {
        copy.push([name, value]);
      } else {
        copy.push(name, value);
      }
    }
    next[index] = copy;
    return next;
  }
  const copy: Record<string, unknown> = { ...(given as Record<string, unknown>) };
  const keys = new Map(ObjectKeys(copy).map((key) => [key.toLowerCase(), key] as const));
  for (const [name, value] of ObjectEntries(headers)) {
    const key = keys.get(name.toLowerCase());
    if (key === undefined) {
      copy[name] = value;
    } else if (LIST_RESPONSE_HEADERS.has(name)) {
      copy[key] = combineListValue(copy[key], value);
    }
  }
  next[index] = copy;
  return next;
};

/** Write the span's return headers when the response's head is about to be written (`writeHead`, which node
 * also calls for an implicit head from `write`/`end`, so streaming + SSE responses carry them). Guarded: a
 * flushed response or a hostile response must never break the request (the headers are best-effort RUM
 * correlation). A response without `writeHead` (a structural double) gets them eagerly via `setHeader`. */
const applyReturnHeaders = (span: ServerRequestSpan, res: ServerResponseLike): void => {
  try {
    if (res.headersSent) {
      return;
    }
    const headers = span.responseHeaders();
    if (ObjectKeys(headers).length === 0) {
      return; // nothing to write (traceResponse off, or no transaction): the response is left completely untouched
    }
    const original = res.writeHead;
    if (typeof original !== 'function') {
      setProgressive(res, headers);
      return;
    }
    let done = false;
    const wrote = new Set<string>();
    // setHeader is not idempotent for list headers (it appends to an existing value): write each header once per response
    const writeOnce = (subset: Record<string, string>): void => {
      for (const [name, value] of ObjectEntries(subset)) {
        if (!wrote.has(name)) {
          setProgressive(res, { [name]: value });
          wrote.add(name); // only once it was written: a throwing write is retried on the next head
        }
      }
    };
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      let finalArgs = args;
      if (!done) {
        done = true;
        try {
          if (!res.headersSent) {
            const index =
              asObject(args[2]) !== undefined ? 2 : asObject(args[1]) !== undefined ? 1 : -1; // node: `obj ??= reason`
            const progressive = (res.getHeaderNames?.().length ?? 0) > 0;
            if (index === -1 && !progressive) {
              // No headers argument: ADD one (no `setHeader`, which would put node on its slow merge path for any
              // later `writeHead(status, headers)` of the app, e.g. after a failed first attempt it retries).
              const at = typeof args[1] === 'string' ? 2 : 1;
              finalArgs = [...args];
              finalArgs[at] = { ...headers };
            } else if (index === -1) {
              writeOnce(headers);
            } else if (!progressive) {
              finalArgs = foldIntoHeadersArg(args, index, headers);
            } else {
              // The app set progressive headers AND passes a headers argument: node applies that argument with
              // `setHeader`, replacing same-named entries. A header the argument names is folded INTO it (so
              // an app list entry is kept next to ours); the rest go through `setHeader`.
              const named = namesInHeadersArg(args[index] as object);
              const inArg: Record<string, string> = {};
              const rest: Record<string, string> = {};
              for (const [name, value] of ObjectEntries(headers)) {
                (named.has(name.toLowerCase()) ? inArg : rest)[name] = value;
              }
              writeOnce(rest);
              finalArgs = foldIntoHeadersArg(args, index, inArg);
            }
          }
        } catch {
          finalArgs = args; // best-effort: never break the response over a correlation header
        }
      }
      try {
        return ReflectApply(original, this, finalArgs);
      } catch (error) {
        // a head that failed before it was written (an invalid status the app catches and retries): let the
        // retry carry our headers too (what was already `setHeader`-ed is not written twice)
        done = false;
        throw error;
      }
    };
    // non-enumerable: the response object keeps its own-key shape (nothing iterating it sees our wrapper)
    ObjectDefineProperty(res, 'writeHead', {
      value: wrapped,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // best-effort
  }
};

/** An installable server instrumentation — `install()`/`uninstall()` are idempotent and driven by
 * launch/stop. The shared shape for the node:http patch AND the per-runtime native serve wraps
 * (Bun.serve) that platforms inject via the launch seam. */
export interface ServerInstallable {
  install(): void;
  uninstall(): void;
  /**
   * Optional: file everything the instrumentation is still holding back (a report waiting on the app's recovery verdict), now.
   * Launch calls it before `flush()` (not final) and on `stop()` / before a crash exit (`final`: the process is going away), so a shutdown never loses a held report.
   */
  drain?(final?: boolean): void;
}

/** The node:http server interceptor — a {@link ServerInstallable} patching http(s).Server.prototype.emit. */
export type HttpServerInterceptor = ServerInstallable;

/** Default self-isolation: skip the SDK's own inbound traffic, tagged X-Bugsee-Internal (node lowercases). */
const defaultIsInternal = (headers: IncomingHeaders): boolean =>
  headers != null && headers['x-bugsee-internal'] !== undefined;

const readTraceparent = (headers: IncomingHeaders): string | undefined => {
  const tp = headers?.traceparent;
  return typeof tp === 'string' ? tp : undefined;
};

interface Patch {
  proto: ProtoWithEmit;
  hadOwn: boolean;
  original: EmitFn;
  patched: EmitFn;
}

export function createHttpServerInterceptor(
  options: HttpServerInterceptorOptions = {},
): HttpServerInterceptor {
  const target = options.target ?? ({ http, https } as unknown as HttpServerTarget);
  const isInternal = options.isInternal ?? defaultIsInternal;
  const runOptions: ServerInstrumentOptions = {};
  if (options.getClient !== undefined) {
    runOptions.getClient = options.getClient;
  }
  if (options.newContextId !== undefined) {
    runOptions.newContextId = options.newContextId;
  }
  if (options.traceResponse !== undefined) {
    runOptions.traceResponse = options.traceResponse;
  }

  let installed = false;
  let patches: Patch[] = [];

  // One liveness cell PER INSTALL, flipped off on uninstall: a layer another library stacked on top of ours cannot be unwound, so it
  // keeps calling our wrapper, which must then be a pure pass-through. Per install (not per interceptor) so a reinstall never
  // revives the stale wrapper of the previous one.
  let live = { on: false };

  const makePatched = (original: EmitFn, cell: { on: boolean }): EmitFn =>
    function patchedEmit(this: unknown, event, ...rest): boolean {
      if (!cell.on || event !== 'request') {
        return original.call(this, event, ...rest);
      }
      const req = rest[0] as ServerRequestLike | undefined;
      const res = rest[1] as ServerResponseLike | undefined;
      // Round 22: the request is the application's (a server may be built with its own IncomingMessage class). One the SDK cannot
      // read (a throwing getter, a revoked Proxy) is served UNinstrumented: never a throw out of `server.emit('request')`, which left
      // the handler unrun.
      let request: { method: string; url: string; traceparent: string | undefined } | undefined;
      try {
        if (req !== undefined && res !== undefined && !isInternal(req.headers)) {
          request = {
            method: req.method ?? 'GET',
            url: req.url ?? '',
            traceparent: readTraceparent(req.headers),
          };
        }
      } catch {
        request = undefined;
      }
      if (request === undefined || res === undefined) {
        return original.call(this, event, ...rest);
      }

      return runServerRequest(request, runOptions, (span) => {
        // Arm the BE→FE return headers: they are folded in when the head is written (also for the implicit
        // head of a streaming response). A no-op when `traceResponse: false` (or both switches are off).
        applyReturnHeaders(span, res);
        // Finish on 'close' — it fires AFTER 'finish' (and after any dedicated adapter's own 'finish'
        // listener), so when this span is the OWNER and an adapter refines it (re-entrancy), the adapter's
        // route lands in the txn name before we finish. writableFinished distinguishes a completed
        // response (finish OK/ERROR by status) from a client abort (cancel → CANCELLED).
        // Round 22: guarded, both the subscription (a response without `once`) and the listener (a throwing getter threw out of
        // the application's `res.emit('close')`): a response the SDK cannot read is CANCELLED, not left open.
        try {
          res.once('close', () => {
            let finished: boolean;
            let status: number;
            try {
              finished = res.writableFinished;
              status = res.statusCode;
            } catch {
              span.cancel();
              return;
            }
            if (finished) {
              span.finish(status);
            } else {
              span.cancel();
            }
          });
        } catch {
          span.cancel();
        }
        return original.call(this, event, ...rest);
      });
    };

  return {
    install(): void {
      if (installed) {
        return;
      }
      installed = true;
      live = { on: true };
      for (const ctor of [target.http.Server, target.https.Server]) {
        const proto = ctor.prototype;
        const hadOwn = ObjectHasOwn(proto, 'emit');
        const original = proto.emit;
        const patched = makePatched(original, live);
        patches.push({ proto, hadOwn, original, patched });
        proto.emit = patched;
      }
    },
    uninstall(): void {
      if (!installed) {
        return;
      }
      installed = false;
      live.on = false;
      for (const { proto, hadOwn, original, patched } of patches) {
        if (proto.emit !== patched) {
          // Another library patched `emit` after us: restoring `original` would silently remove THEIR layer too. Leave the chain
          // alone; our wrapper is inert (its install's cell is off) and drops out of the chain only when they unwind theirs.
          continue;
        }
        if (hadOwn) {
          proto.emit = original;
        } else {
          // The original emit was inherited (EventEmitter.prototype.emit) — remove our own-property
          // override so the prototype returns to its pristine, inheriting shape.
          delete (proto as { emit?: EmitFn }).emit;
        }
      }
      patches = [];
    },
  };
}

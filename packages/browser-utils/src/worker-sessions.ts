// Worker-session registry: lets a PAGE's Bugsee recognise an uncaught error that really belongs to a dedicated
// Worker which runs Bugsee ITSELF. The browser re-reports a worker's uncaught error on the page's `window` (when
// `worker.onerror` does not cancel it), so without this the page would file a second report for the same throw.
//
// Cross-context channel: a same-origin `BroadcastChannel`. A worker announces its script URL when its error
// detection is on; the page asks "who" when it starts observing, so a worker that launched first is found too.
// Everything is best-effort: no channel / a throwing channel means "owns nothing" (the page reports as before).

/** One shared name for every page/worker of an origin. */
export const WORKER_SESSIONS_CHANNEL = 'bugsee.worker-sessions';

/** The slice of `BroadcastChannel` used here. */
export interface WorkerSessionChannel {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

export type WorkerSessionChannelFactory = (name: string) => WorkerSessionChannel;

export interface WorkerSessionOptions {
  /** Test seam / non-standard hosts. Defaults to the global `BroadcastChannel` (absent = silent no-op). */
  createChannel?: WorkerSessionChannelFactory;
  /** Sink for a channel that throws (reported, never rethrown). */
  onError?: (error: unknown) => void;
  /** Observer only: the window whose `pagehide`/`pageshow` park the channel so an open listener cannot block the
   *  back/forward cache. Absent = the channel stays open from start() to stop(). */
  page?: PageEvents;
  /** Test seam: the clock (ms). Defaults to `Date.now`. */
  now?: () => number;
  /** Test seam: run `fn` every `ms`, returning a canceller. Defaults to an unref'd `setInterval`. */
  every?: (fn: () => void, ms: number) => () => void;
}

/** A live worker re-announces this often... */
export const WORKER_HEARTBEAT_MS = 10_000;
/** ...and the page forgets one it has not heard from for this long (a `terminate()`d worker sends no `gone`). */
export const WORKER_SESSION_TTL_MS = 35_000;

function defaultEvery(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/** The slice of `window` used to park the channel across bfcache navigations. */
export interface PageEvents {
  addEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: { persisted?: boolean }) => void,
  ): void;
  removeEventListener(
    type: 'pagehide' | 'pageshow',
    listener: (event: { persisted?: boolean }) => void,
  ): void;
}

export interface WorkerSessionObserver {
  /** Open the channel and ask running workers to announce. Idempotent. */
  start(): void;
  /** Close the channel and forget every announced worker. Idempotent. */
  stop(): void;
  /** True when `filename` is the script URL of a worker that announced itself. */
  owns(filename: string): boolean;
  /** How many live worker sessions are currently tracked (entries are pruned on every message and lookup): diagnostics and tests. */
  size(): number;
}

const stripFragment = (url: string): string => {
  const hash = url.indexOf('#');
  return hash < 0 ? url : url.slice(0, hash);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function open(options: WorkerSessionOptions): WorkerSessionChannel | undefined {
  try {
    const create =
      options.createChannel ??
      ((): WorkerSessionChannelFactory | undefined => {
        const Ctor = (
          globalThis as { BroadcastChannel?: new (name: string) => WorkerSessionChannel }
        ).BroadcastChannel;
        return Ctor === undefined ? undefined : (name) => new Ctor(name);
      })();
    return create?.(WORKER_SESSIONS_CHANNEL);
  } catch (error) {
    try {
      options.onError?.(error);
    } catch {
      // the host's own sink threw: nothing left to tell
    }
    return undefined;
  }
}

function close(channel: WorkerSessionChannel | undefined): void {
  try {
    channel?.close();
  } catch {
    // already closed / torn down
  }
}

/** Page side: collects the script URLs of workers that run Bugsee. */
export function observeWorkerSessions(options: WorkerSessionOptions = {}): WorkerSessionObserver {
  let channel: WorkerSessionChannel | undefined;
  // url -> (id -> last heard at): one instance stopping must not hide the others, and a worker that vanished
  // without a `gone` (terminate(), page teardown) expires instead of silencing its URL forever.
  const urls = new Map<string, Map<string, number>>();
  const now = options.now ?? Date.now;
  const sweep = (): void => {
    const cutoff = now() - WORKER_SESSION_TTL_MS;
    for (const [url, ids] of urls) {
      for (const [id, seen] of ids) {
        if (seen < cutoff) {
          ids.delete(id);
        }
      }
      if (ids.size === 0) {
        urls.delete(url);
      }
    }
  };
  const guarded = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // the host's own sink threw: nothing left to tell
    }
  };
  const connect = (): void => {
    if (channel !== undefined) {
      return;
    }
    const opened = open(options);
    if (opened === undefined) {
      return;
    }
    channel = opened;
    opened.onmessage = (event) => {
      const data = event.data;
      if (!isRecord(data) || typeof data.url !== 'string' || typeof data.id !== 'string') {
        return;
      }
      const url = stripFragment(data.url);
      if (url === '') {
        return; // nothing a script error could ever name
      }
      sweep();
      if (data.t === 'worker') {
        urls.set(url, (urls.get(url) ?? new Map()).set(data.id, now()));
      } else if (data.t === 'gone') {
        const ids = urls.get(url);
        ids?.delete(data.id);
        if (ids?.size === 0) {
          urls.delete(url);
        }
      }
    };
    try {
      opened.postMessage({ t: 'who' });
    } catch (error) {
      guarded(error);
    }
  };
  const disconnect = (): void => {
    close(channel);
    channel = undefined;
    urls.clear();
  };
  let running = false;
  // A channel with a live listener keeps a page out of the back/forward cache: park it while the page is hidden
  // into history and re-ask the workers when it is shown again.
  const park = (): void => disconnect();
  const resume = (): void => {
    if (running) {
      connect();
    }
  };
  const attemptPage = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      guarded(error);
    }
  };
  return {
    start(): void {
      if (running) {
        return;
      }
      running = true;
      connect();
      attemptPage(() => {
        options.page?.addEventListener('pagehide', park);
        options.page?.addEventListener('pageshow', resume);
      });
    },
    stop(): void {
      running = false;
      attemptPage(() => {
        options.page?.removeEventListener('pagehide', park);
        options.page?.removeEventListener('pageshow', resume);
      });
      disconnect();
    },
    size() {
      let count = 0;
      for (const ids of urls.values()) {
        count += ids.size;
      }
      return count;
    },
    owns(filename) {
      if (typeof filename !== 'string' || filename === '') {
        return false;
      }
      sweep();
      return urls.has(stripFragment(filename));
    },
  };
}

/** Worker side: announce this worker's script URL (and answer page queries) until the returned stop() runs. */
export function announceWorkerSession(options: WorkerSessionOptions & { url: string }): () => void {
  const channel = open(options);
  if (channel === undefined) {
    return () => undefined;
  }
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const hello = (): void => {
    try {
      channel.postMessage({ t: 'worker', url: options.url, id });
    } catch (error) {
      try {
        options.onError?.(error);
      } catch {
        // the host's own sink threw (this runs in a message handler: it must not become an uncaught error)
      }
    }
  };
  channel.onmessage = (event) => {
    if (isRecord(event.data) && event.data.t === 'who') {
      hello();
    }
  };
  hello();
  const cancelHeartbeat = (options.every ?? defaultEvery)(hello, WORKER_HEARTBEAT_MS);
  let stopped = false;
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    cancelHeartbeat();
    try {
      channel.postMessage({ t: 'gone', url: options.url, id });
    } catch {
      // channel already unusable
    }
    close(channel);
  };
}

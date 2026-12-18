// The page script of the replay-capture benchmark (#472). It runs in the benchmark's headless Chromium, next to
// a static page that already holds the synthetic table (`synthetic-dom.ts`), and drives the REAL rrweb record
// bundle (`@bugsee/rrweb`) with the REAL masking options (`resolveReplayMaskingOptions`, the SDK defaults:
// every text node masked, inputs masked, media blocked), in two modes:
//   `raw`      `record()` called directly: the engine plus the masking selectors, nothing else.
//   `provider` the SDK's replay capture provider: the same plus the blocked-iframe guard, the URL scrubbing walk
//              over every event, and the entry plumbing.
//
// It measures MAIN-THREAD time, in the page: wall time around the synchronous call that does the work
// (`performance.now()`), plus the sum of the Long Tasks the browser reports for the window. Emitted bytes are
// the JSON length (UTF-16 units, = bytes for the ASCII masked output) of the events produced. Nothing here gates on a number; `run.mts` reports them.
import { createReplayCaptureProvider, resolveReplayMaskingOptions } from '@bugsee/replay';
import { type eventWithTime, record } from '@bugsee/rrweb';
import { buildRows, CONTROL_TEXT, SECRET_MARKER } from './synthetic-dom';

export type BenchMode = 'raw' | 'provider';

/** Metrics of one phase. */
export interface PhaseResult {
  /** Main-thread wall time of the work, ms. */
  ms: number;
  /** Sum of the Long Task durations the browser reported inside the phase window, ms. */
  longTaskMs: number;
  /** Number of those Long Tasks. */
  longTasks: number;
  /** JSON size of the events the phase emitted, bytes. */
  bytes: number;
  /** Number of events the phase emitted. */
  events: number;
}

export interface RunResult {
  mode: BenchMode;
  /** Every DOM node (elements + text) of the page when the run started. */
  nodes: number;
  /** Elements alone. */
  elements: number;
  /** `record()` / `provider.start()`: the opening full snapshot of a cold recorder. */
  start: PhaseResult;
  /** An explicit full-snapshot checkout (`record.takeFullSnapshot(true)`) of the same DOM. */
  checkout: PhaseResult;
  /** One mutation batch inserting every row in a single task. */
  mutation: PhaseResult & {
    /** `tbody.appendChild(fragment)` itself, ms (the page's own cost, not the recorder's). */
    appendMs: number;
    /** `tr.bs-table-data-row` nodes the mutation events report as added (a check that the batch was seen whole). */
    addedRows: number;
    /** All nodes those events add (about 68k for the default page). */
    addedNodes: number;
  };
  /** Per-row user text found anywhere in the emitted events (must be false: masking stayed on). */
  leaked: boolean;
  /** What the provider reported through `onError` (it swallows its own handler's throws, so it is collected here). */
  errors: string[];
  /** The unmasked control paragraph was recorded in the clear (so a recorder that saw nothing cannot pass). */
  controlSeen: boolean;
}

interface Stamped {
  event: eventWithTime;
  at: number;
}

const settle = (ms = 150): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, ms));
  });

function countNodes(): number {
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL);
  let n = 0;
  while (walker.nextNode()) n++;
  return n;
}

const longTasks: PerformanceEntry[] = [];
const observer = new PerformanceObserver((list) => {
  longTasks.push(...list.getEntries());
});
observer.observe({ type: 'longtask', buffered: true });

/** Long Tasks that OVERLAP [from, to]. The task holding the work usually began before it (the harness's own
 *  call), so "started inside" would miss exactly the task being measured. */
async function longTasksIn(from: number, to: number): Promise<{ ms: number; count: number }> {
  await settle(); // the observer delivers asynchronously
  longTasks.push(...observer.takeRecords());
  const inside = longTasks.filter((t) => t.startTime + t.duration >= from && t.startTime <= to);
  return { ms: inside.reduce((sum, t) => sum + t.duration, 0), count: inside.length };
}

const eventSource = (event: eventWithTime): number | undefined =>
  (event as { data?: { source?: number } }).data?.source;

interface AddedNode {
  node?: { tagName?: string; attributes?: { class?: unknown } };
}

const mutationData = (event: eventWithTime): { source?: number; adds?: AddedNode[] } | undefined =>
  (event as { data?: { source?: number; adds?: AddedNode[] } }).data;

/** Entries a mutation event adds (rrweb lists every added NODE, not every row). */
function mutationAdds(event: eventWithTime): number {
  const data = mutationData(event);
  return data?.source === 0 ? (data.adds?.length ?? 0) : 0;
}

/** Added `tr.bs-table-data-row` nodes: the rows themselves (the nested layout table's plain `tr` is not one). */
function addedRowCount(event: eventWithTime): number {
  const data = mutationData(event);
  if (data?.source !== 0) return 0;
  return (data.adds ?? []).filter(
    (a) => a.node?.tagName === 'tr' && a.node.attributes?.class === 'bs-table-data-row',
  ).length;
}

async function runOnce(mode: BenchMode): Promise<RunResult> {
  const stamped: Stamped[] = [];
  const errors: string[] = [];
  const sink = (event: eventWithTime): void => {
    stamped.push({ event, at: performance.now() });
  };
  const masking = resolveReplayMaskingOptions({});
  const nodes = countNodes();
  const elements = document.getElementsByTagName('*').length;
  await settle();
  longTasks.length = 0;
  observer.takeRecords();

  const phase = async (
    work: () => void | Promise<void>,
    afterWork?: () => Promise<number>,
  ): Promise<PhaseResult> => {
    const firstEvent = stamped.length;
    const t0 = performance.now();
    await work();
    const t1 = afterWork ? await afterWork() : performance.now();
    const lt = await longTasksIn(t0, t1);
    const events = stamped.slice(firstEvent).map((s) => s.event);
    return {
      ms: t1 - t0,
      longTaskMs: lt.ms,
      longTasks: lt.count,
      bytes: JSON.stringify(events).length,
      events: events.length,
    };
  };

  let stop: (() => void) | undefined;
  let provider: ReturnType<typeof createReplayCaptureProvider> | undefined;
  const start = await phase(() => {
    if (mode === 'raw') {
      stop = record({
        ...masking,
        recordCrossOriginIframes: false,
        emit: sink,
      } as never) as (() => void) | undefined;
    } else {
      provider = createReplayCaptureProvider({
        record: record as never,
        masking,
        onError: (error) => {
          errors.push(String(error));
        },
      });
      provider.init({
        captureAggregator: { addEntry: (entry: { data: unknown }) => sink(entry.data as never) },
      } as never);
      provider.start({} as never);
    }
  });
  await settle();

  const takeFullSnapshot = (record as unknown as { takeFullSnapshot(checkout?: boolean): void })
    .takeFullSnapshot;
  const checkout = await phase(() => takeFullSnapshot(true));
  await settle();

  // Empty the table first (not measured), so the measured batch is purely additions.
  const tbody = document.getElementById('rows') as HTMLElement;
  const rowCount = tbody.children.length;
  tbody.replaceChildren();
  await settle(300);
  const template = document.createElement('template');
  template.innerHTML = buildRows(rowCount); // the page's own work: parsed in its own task, before the window
  const fragment = template.content;
  await settle(); // so the parse is not part of the task that holds the measured insert

  let appendEnd = 0;
  let appendMs = 0;
  const mutation = await phase(
    () => {
      const a0 = performance.now();
      tbody.appendChild(fragment);
      appendEnd = performance.now();
      appendMs = appendEnd - a0;
    },
    async () => {
      // The MutationObserver callback runs as a microtask after this task; the batch is done when its event
      // has been emitted. Wait for it (bounded), then take the time it returned.
      const deadline = performance.now() + 30_000;
      while (!stamped.some((s) => s.at >= appendEnd && mutationAdds(s.event) > 0)) {
        if (performance.now() > deadline) throw new Error('the mutation batch was never emitted');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await settle();
      return Math.max(
        ...stamped.filter((s) => s.at >= appendEnd && eventSource(s.event) === 0).map((s) => s.at),
      );
    },
  );
  // The phase window began just before the append; the recorder's work starts when the append returned.
  mutation.ms -= appendMs;
  const after = stamped.filter((s) => s.at >= appendEnd);
  const addedRows = after.reduce((sum, s) => sum + addedRowCount(s.event), 0);
  const addedNodes = after.reduce((sum, s) => sum + mutationAdds(s.event), 0);

  if (mode === 'raw') stop?.();
  else provider?.stop();

  const all = JSON.stringify(stamped.map((s) => s.event));
  return {
    mode,
    nodes,
    elements,
    start,
    checkout,
    mutation: { ...mutation, appendMs, addedRows, addedNodes },
    errors,
    leaked: all.includes(SECRET_MARKER),
    controlSeen: all.includes(CONTROL_TEXT),
  };
}

/** Result of one checkout-cadence run (#485). */
export interface CadenceResult {
  adaptive: boolean;
  elements: number;
  windowMs: number;
  /** FullSnapshots emitted, the opening one included. */
  snapshots: number;
  /** Seconds between consecutive FullSnapshots (event timestamps). */
  gapsS: number[];
  /** Meta to FullSnapshot arrival at the sink, per snapshot, ms (serialization + SDK work). */
  snapshotMs: number[];
  /** Sum of snapshotMs: main-thread time spent on snapshots over the window. */
  totalSnapshotMs: number;
  /** Events the page's own 1 Hz attribute change produced (the recorder stayed live). */
  mutations: number;
}

/**
 * The periodic checkout over a real-time window, with the provider's defaults as launch derives them for a 60 s
 * recording window (base 30 s; adaptive ceiling 60 s). A tiny attribute change once a second keeps the recorder
 * receiving events (rrweb checks the interval on an event, as the provider does).
 */
async function runCadence(adaptive: boolean, windowMs: number): Promise<CadenceResult> {
  const stamped: { event: eventWithTime; at: number }[] = [];
  const provider = createReplayCaptureProvider({
    record: record as never,
    masking: resolveReplayMaskingOptions({}),
    checkoutEveryNms: 30_000,
    ...(adaptive ? { adaptiveCheckout: { maxEveryNms: 60_000 } } : {}),
  });
  provider.init({
    captureAggregator: {
      addEntry: (entry: { data: unknown }) =>
        stamped.push({ event: entry.data as eventWithTime, at: performance.now() }),
    },
  } as never);
  provider.start({} as never);
  const t0 = performance.now();
  let n = 0;
  while (performance.now() - t0 < windowMs) {
    document.body.setAttribute('data-bench-tick', String(n++));
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  provider.stop();
  const snaps = stamped.filter((s) => s.event.type === 2);
  const snapshotMs: number[] = [];
  for (const snap of snaps) {
    const meta = [...stamped].reverse().find((s) => s.event.type === 4 && s.at <= snap.at);
    snapshotMs.push(meta ? snap.at - meta.at : 0);
  }
  return {
    adaptive,
    elements: document.getElementsByTagName('*').length,
    windowMs,
    snapshots: snaps.length,
    gapsS: snaps
      .slice(1)
      .map((s, i) => (s.event.timestamp - (snaps[i]?.event.timestamp ?? 0)) / 1000),
    snapshotMs,
    totalSnapshotMs: snapshotMs.reduce((a, b) => a + b, 0),
    mutations: stamped.filter((s) => eventSource(s.event) === 0).length,
  };
}

(
  window as unknown as { __bench: { runOnce: typeof runOnce; runCadence: typeof runCadence } }
).__bench = { runOnce, runCadence };

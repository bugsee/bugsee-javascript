// Research probe for issue #477 (bound DOM-capture cost). Same synthetic page and masking as the #472 benchmark
// (`../page.ts`), but every phase is a separate call from Node, so the runner can wrap ONE phase in a CPU profile,
// count the selector calls it makes, or dump the events it emitted. It runs `record()` directly (the `raw` mode of
// the benchmark); the rrweb build is whatever `@bugsee/rrweb-record` resolves to (the runner can alias it to a
// fork build).
import { resolveReplayMaskingOptions } from '@bugsee/replay';
import { type eventWithTime, record } from '@bugsee/rrweb';
import { buildRows, CONTROL_TEXT, SECRET_MARKER } from '../synthetic-dom';

export type ProbePhase = 'start' | 'checkout' | 'mutation';

export interface ProbeResult {
  ms: number;
  bytes: number;
  events: number;
  /** `Element.prototype.matches` / `closest` / `webkitMatchesSelector` calls inside the phase (only with counting on). */
  calls?: Record<string, number>;
  /** Extra phase-specific numbers. */
  extra?: Record<string, number>;
}

interface Stamped {
  event: eventWithTime;
  at: number;
}

const stamped: Stamped[] = [];
const byPhase: Partial<Record<ProbePhase, eventWithTime[]>> = {};
let stop: (() => void) | undefined;
const counts: Record<string, number> = {};
let counting = false;
let layoutFirst = false;

function installCounters(): void {
  const proto = Element.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['matches', 'closest', 'getAttribute', 'getBoundingClientRect']) {
    const original = proto[name];
    if (typeof original !== 'function') continue;
    counts[name] = 0;
    proto[name] = function (this: Element, ...args: unknown[]) {
      if (counting) counts[name] = (counts[name] ?? 0) + 1;
      return original.apply(this, args);
    };
  }
  const nodeProto = Node.prototype as unknown as Record<string, unknown>;
  for (const name of ['parentNode', 'childNodes']) {
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, name);
    if (!desc?.get) continue;
    const get = desc.get;
    counts[name] = 0;
    Object.defineProperty(nodeProto, name, {
      ...desc,
      get(this: Node) {
        if (counting) counts[name] = (counts[name] ?? 0) + 1;
        return get.call(this);
      },
    });
  }
}

const settle = (ms = 150): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, ms));
  });

async function measure(
  phase: ProbePhase,
  work: () => void | Promise<void>,
  done?: () => Promise<number>,
): Promise<ProbeResult> {
  for (const k of Object.keys(counts)) counts[k] = 0;
  const first = stamped.length;
  counting = true;
  const t0 = performance.now();
  await work();
  const t1 = done ? await done() : performance.now();
  counting = false;
  const events = stamped.slice(first).map((s) => s.event);
  byPhase[phase] = events;
  // the FIRST stringify of the fresh event objects (what the SDK's aggregator pays), timed
  const j0 = performance.now();
  const json = JSON.stringify(events);
  const stringifyMs = performance.now() - j0;
  return {
    extra: { stringifyMs },
    ms: t1 - t0,
    bytes: json.length,
    events: events.length,
    calls: Object.keys(counts).length ? { ...counts } : undefined,
  };
}

let appendEnd = 0;
let fragment: DocumentFragment | undefined;

const probe = {
  init(options: { count: boolean; layoutFirst?: boolean }): { nodes: number; elements: number } {
    if (options.count) installCounters();
    layoutFirst = options.layoutFirst === true;
    const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL);
    let nodes = 0;
    while (walker.nextNode()) nodes++;
    return { nodes, elements: document.getElementsByTagName('*').length };
  },

  start(extraOptions: Record<string, unknown> = {}): Promise<ProbeResult> {
    if ((extraOptions as { __noRecord?: boolean }).__noRecord) return measure('start', () => {});
    return measure('start', () => {
      stop = record({
        ...resolveReplayMaskingOptions({}),
        recordCrossOriginIframes: false,
        ...extraOptions,
        emit: (event: eventWithTime) => {
          stamped.push({ event, at: performance.now() });
        },
      } as never) as (() => void) | undefined;
    });
  },

  checkout(): Promise<ProbeResult> {
    const take = (record as unknown as { takeFullSnapshot(checkout?: boolean): void })
      .takeFullSnapshot;
    return measure('checkout', () => take(true));
  },

  /** Not measured: empty the table, parse the rows into a fragment. */
  async prepareMutation(): Promise<void> {
    const tbody = document.getElementById('rows') as HTMLElement;
    const rows = tbody.children.length;
    tbody.replaceChildren();
    await settle(300);
    const template = document.createElement('template');
    template.innerHTML = buildRows(rows);
    fragment = template.content;
    await settle();
  },

  async mutation(): Promise<ProbeResult> {
    let appendMs = 0;
    const result = await measure(
      'mutation',
      () => {
        const tbody = document.getElementById('rows') as HTMLElement;
        const a0 = performance.now();
        tbody.appendChild(fragment as DocumentFragment);
        if (layoutFirst) void document.body.offsetHeight; // the page's own layout, before the recorder runs
        appendEnd = performance.now();
        appendMs = appendEnd - a0;
      },
      async () => {
        const deadline = performance.now() + 30_000;
        // a mutation event, or (storm mode) the full snapshot that replaced the batch
        const isMutation = (e: eventWithTime) =>
          (e as { type?: number }).type === 2 ||
          ((e as { type?: number }).type === 3 &&
            (e as { data?: { source?: number } }).data?.source === 0);
        while (!stamped.some((s) => s.at >= appendEnd && isMutation(s.event))) {
          if (performance.now() > deadline) throw new Error('the mutation batch was never emitted');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await settle();
        return Math.max(
          ...stamped.filter((s) => s.at >= appendEnd && isMutation(s.event)).map((s) => s.at),
        );
      },
    );
    result.ms -= appendMs;
    result.extra = { ...result.extra, appendMs };
    return result;
  },

  /**
   * Virtualized-list churn: `frames` animation frames in a row, each removing the first `k` rows and appending `k`
   * new ones (a list scrolled by k rows per frame). Returns the bytes the recorder emitted for it, after letting any
   * deferred work finish. The CPU cost is read from outside (CDP Performance metrics).
   */
  async churn(options: {
    frames: number;
    k: number;
    tail?: boolean;
    /** the recorder's coalescing window, ms (0 if none): the drain wait must outlast it */
    drainMs?: number;
  }): Promise<ProbeResult> {
    const tbody = document.getElementById('rows') as HTMLElement;
    let next = 100_000;
    const first = stamped.length;
    const t0 = performance.now();
    for (let f = 0; f < options.frames; f++) {
      await new Promise((r) => requestAnimationFrame(r));
      // scroll: drop k rows at the top; tail: re-render the k rows added last frame (a live-updating block)
      for (let i = 0; i < options.k; i++)
        (options.tail && f > 0 ? tbody.lastElementChild : tbody.firstElementChild)?.remove();
      const template = document.createElement('template');
      template.innerHTML = buildRows(options.k, next);
      next += options.k;
      tbody.appendChild(template.content);
    }
    // let deferred recorder work finish: at least two coalescing windows, then a quiet period
    await settle(Math.max(500, 2 * (options.drainMs ?? 0) + 200));
    const events = stamped.slice(first).map((s) => s.event);
    return {
      ms: performance.now() - t0,
      bytes: JSON.stringify(events).length,
      events: events.length,
    };
  },

  /** JSON of the events a phase emitted (for the byte breakdown). */
  events(phase: ProbePhase): string {
    return JSON.stringify(byPhase[phase] ?? []);
  },

  /** Masking still held and the control was recorded. */
  check(): { leaked: boolean; controlSeen: boolean } {
    const all = JSON.stringify(stamped.map((s) => s.event));
    return { leaked: all.includes(SECRET_MARKER), controlSeen: all.includes(CONTROL_TEXT) };
  },

  stop(): void {
    stop?.();
  },
};

(window as unknown as { __probe: typeof probe }).__probe = probe;

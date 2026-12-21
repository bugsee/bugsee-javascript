// The page script of `test/background-scheduler.browser.e2e.ts` (#519): the REAL `@bugsee/browser` launch, a large captured window,
// and a main-thread monitor around one handled-error report. `?plain` launches with a scheduler that has only the core timers (the
// behaviour before #519: the whole assembly is one task); without it the browser's own default scheduler is used.
import { launch } from '@bugsee/browser';

interface Win extends Window {
  __E2E_COLLECTOR__?: string;
  __ready?: boolean;
  __measuring?: boolean;
  __fill?: (count: number) => void;
  __measure?: () => Promise<{
    maxTaskMs: number;
    longTasks: number;
    longTaskTotalMs: number;
    maxInputDelayMs: number;
    inputEvents: number;
    loafSdk: number;
    elapsedMs: number;
  }>;
}
const w = window as unknown as Win;

(async () => {
  const plain = new URLSearchParams(location.search).has('plain');
  const client = await launch('e2e-app-token', {
    endpoint: w.__E2E_COLLECTOR__ as string,
    appVersion: '1.0.0',
    appBuild: '1',
    replay: false,
    persist: false,
    recover: false,
    // `plain`: no postBackground / yield, exactly what the browser had before the scheduler.
    ...(plain
      ? {
          scheduler: {
            setInterval: (cb: () => void, ms: number) => setInterval(cb, ms),
            clearInterval: (h: unknown) => clearInterval(h as number),
          },
        }
      : {}),
  });
  w.__fill = (count) => {
    for (let i = 0; i < count; i += 1) {
      console.log(`entry ${i}`, {
        index: i,
        payload: 'x'.repeat(120),
        nested: { a: i, b: [i, i + 1] },
      });
    }
  };
  w.__measure = async () => {
    const longTasks: number[] = [];
    let loafSdk = 0;
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longTasks.push(e.duration);
    });
    po.observe({ type: 'longtask', buffered: false });
    let loaf: PerformanceObserver | undefined;
    try {
      loaf = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const scripts = (e as unknown as { scripts?: { sourceURL?: string }[] }).scripts ?? [];
          if (scripts.some((s) => (s.sourceURL ?? '').endsWith('/scenario.js'))) loafSdk += 1;
        }
      });
      loaf.observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      loaf = undefined;
    }
    // What a user feels: the INPUT DELAY of real clicks the harness sends while the report is being built (start of the event to the
    // start of its handler; Event Timing reports it for any event slower than 16 ms, a faster one waited less than that).
    document.addEventListener('click', () => undefined);
    let maxInputDelay = 0;
    let inputEvents = 0;
    const ev = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as {
        name: string;
        startTime: number;
        processingStart: number;
      }[]) {
        if (e.name === 'click' || e.name === 'pointerdown' || e.name === 'mousedown') {
          inputEvents += 1;
          maxInputDelay = Math.max(maxInputDelay, e.processingStart - e.startTime);
        }
      }
    });
    ev.observe({
      type: 'event',
      durationThreshold: 16,
      buffered: false,
    } as PerformanceObserverInit);
    w.__measuring = true;
    const start = performance.now();
    await client.logException(new Error('background scheduler e2e'));
    const elapsedMs = performance.now() - start;
    await new Promise((r) => setTimeout(r, 300)); // let the observers deliver
    w.__measuring = false;
    ev.disconnect();
    po.disconnect();
    loaf?.disconnect();
    return {
      maxTaskMs: Math.max(0, ...longTasks),
      longTasks: longTasks.length,
      longTaskTotalMs: longTasks.reduce((a, b) => a + b, 0),
      maxInputDelayMs: maxInputDelay,
      inputEvents,
      loafSdk,
      elapsedMs,
    };
  };
  w.__ready = true;
})();

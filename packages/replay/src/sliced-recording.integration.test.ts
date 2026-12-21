// @vitest-environment jsdom

import { record } from '@bugsee/rrweb';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveReplayMaskingOptions } from './masking';
import {
  createReplayCaptureProvider,
  RECORDER_PERFORMANCE,
  type RecorderPerformance,
} from './recorder';

// The recorder's performance options (RECORDER_PERFORMANCE: the fork's P9 storms, P11 sliced snapshot, P12 sliced
// mutations) through the REAL provider over a REAL rrweb in jsdom. The pages here are small, so a production budget
// (30 ms) never cuts them: `budgetMs: 0` makes the recorder yield every 64 nodes, so every pass and batch below is
// sliced. The fork tests exactness (each part replays on its own, nothing sent twice) with its replay oracle; these
// tests hold what the SDK adds on top: masking and the blocked-iframe guard across parts, the stream's shape for the
// ring (Meta then FullSnapshot, nothing before them), and that a stopped or blacked-out session lets nothing through.

const SLICED: RecorderPerformance = {
  mutationStorm: { snapshot: false },
  sliceSnapshot: { budgetMs: 0 },
  sliceMutations: { budgetMs: 0 },
};

interface Ev {
  type: number;
  data?: { source?: number; adds?: Array<{ node: { tagName?: string; textContent?: string } }> };
}

function harness(performance: RecorderPerformance | false = SLICED) {
  const events: Ev[] = [];
  const errors: unknown[] = [];
  const provider = createReplayCaptureProvider({
    record: record as never, // as `registerReplay` passes it: with its `flush`
    masking: resolveReplayMaskingOptions({}),
    performance,
    onError: (error) => errors.push(error),
  });
  provider.init({
    captureAggregator: { addEntry: (e: { data: unknown }) => events.push(e.data as Ev) },
  } as never);
  return { provider, events, errors };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await tick();
  expect(done(), what).toBe(true);
}

const isMutation = (e: Ev) => e.type === 3 && e.data?.source === 0;
const rowsAdded = (events: Ev[], tag: string) =>
  events
    .filter(isMutation)
    .reduce((n, e) => n + (e.data?.adds ?? []).filter((a) => a.node.tagName === tag).length, 0);

function page(rows: number): void {
  document.body.innerHTML =
    '<p class="bugsee-unmask">CONTROL_TEXT</p>' +
    '<div class="bugsee-block">BLOCKED_SECRET</div>' +
    '<iframe id="f"></iframe>' +
    '<ul id="list">' +
    Array.from(
      { length: rows },
      (_, i) => `<li title="TITLE_SECRET_${i}">SNAP_SECRET_${i}</li>`,
    ).join('') +
    '</ul>';
  const doc = (document.getElementById('f') as HTMLIFrameElement).contentDocument;
  if (doc) doc.body.innerHTML = '<p>IFRAME_SECRET</p>';
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('sliced recording through the replay provider (RECORDER_PERFORMANCE, budget 0)', () => {
  it('turns every performance option on by default', () => {
    expect(RECORDER_PERFORMANCE).toEqual({
      mutationStorm: {},
      sliceSnapshot: {},
      sliceMutations: { afterFrameMinNodes: 50 },
      moveInPlace: true,
    });
    let options: Record<string, unknown> | undefined;
    const provider = createReplayCaptureProvider({
      record: (o) => {
        options = o as Record<string, unknown>;
        return () => {};
      },
      masking: resolveReplayMaskingOptions({}),
    });
    provider.init({ captureAggregator: { addEntry: () => {} } } as never);
    provider.start({} as never);
    provider.stop();
    expect(options).toMatchObject(RECORDER_PERFORMANCE);
  });

  it('a reorder is one add per moved row, each exactly as the snapshot sent it (masked, URLs scrubbed): the replayer reuses it', async () => {
    document.body.innerHTML =
      '<ul id="list">' +
      Array.from(
        { length: 20 },
        (_, i) =>
          `<li title="TITLE_SECRET_${i}"><a href="https://user:PASS_SECRET@example.com/r/${i}?token=TOKEN_SECRET_${i}">ROW_SECRET_${i}</a></li>`,
      ).join('') +
      '</ul>';
    const { provider, events, errors } = harness(RECORDER_PERFORMANCE);
    provider.start({} as never);
    await until('the opening snapshot', () => events.some((e) => e.type === 2));
    type SN = { id: number; attributes?: Record<string, unknown>; childNodes?: SN[] };
    const sent = new Map<number, SN>();
    const walk = (n: SN) => {
      sent.set(n.id, n);
      for (const c of n.childNodes ?? []) walk(c);
    };
    walk((events.find((e) => e.type === 2) as unknown as { data: { node: SN } }).data.node);
    const before = events.length;
    const list = document.getElementById('list') as HTMLElement;
    for (const li of Array.from(list.children).reverse()) list.appendChild(li);
    await until('the reorder', () => events.slice(before).some(isMutation));
    for (let i = 0; i < 5; i++) await tick();
    const muts = events.slice(before).filter(isMutation) as unknown as Array<{
      data: { adds: Array<{ node: SN }>; removes: unknown[] };
    }>;
    const adds = muts.flatMap((m) => m.data.adds);
    expect(muts.flatMap((m) => m.data.removes)).toEqual([]);
    expect(adds).toHaveLength(20); // every row was appended again, the last one too
    for (const add of adds) {
      const snap = sent.get(add.node.id);
      expect(snap).toBeDefined();
      expect(add.node).toEqual({ ...snap, childNodes: [] });
    }
    const out = JSON.stringify(muts);
    expect(out).not.toMatch(/SECRET/);
    expect(errors).toEqual([]);
    provider.stop();
  });

  it('a report flushes what the recorder holds: a batch waiting for the next frame is in the store before the snapshot', async () => {
    document.body.innerHTML = '<ul id="list"></ul>';
    const { provider, events, errors } = harness(RECORDER_PERFORMANCE);
    provider.start({} as never);
    await until('the opening snapshot', () => events.some((e) => e.type === 2));
    const list = document.getElementById('list') as HTMLElement;
    list.insertAdjacentHTML(
      'beforeend',
      Array.from({ length: 100 }, (_, i) => `<li>ROW_SECRET_${i}</li>`).join(''),
    );
    await Promise.resolve(); // the observer took the batch: 100 rows (over afterFrameMinNodes) wait for the next frame
    await Promise.resolve();
    expect(rowsAdded(events, 'li')).toBe(0);
    provider.prepareSnapshot?.({ start: 0, end: Date.now() }); // what the client calls right before a report's snapshot
    expect(rowsAdded(events, 'li')).toBe(100);
    expect(JSON.stringify(events)).not.toMatch(/ROW_SECRET/);
    for (let i = 0; i < 5; i++) await tick();
    expect(rowsAdded(events, 'li')).toBe(100); // nothing of it again later
    expect(errors).toEqual([]);
    provider.stop();
  });

  it('`performance: false` records as rrweb does: the snapshot before record() returns', () => {
    page(400);
    const { provider, events } = harness(false);
    provider.start({} as never);
    expect(events.map((e) => e.type).slice(0, 2)).toEqual([4, 2]);
    provider.stop();
  });

  it('a sliced snapshot: Meta + FullSnapshot first and together, masked as of emission, guard silent', async () => {
    page(400);
    const { provider, events, errors } = harness();
    provider.start({} as never);
    expect(events, 'the 400-row snapshot was cut at 64 nodes').toHaveLength(0);
    // changed while the pass runs: a row it may already have serialized is blocked, a new one is added
    document.querySelector('li')?.setAttribute('class', 'bugsee-block');
    document.getElementById('list')?.insertAdjacentHTML('beforeend', '<li>LATE_SECRET</li>');
    await until('the FullSnapshot', () => events.some((e) => e.type === 2));
    expect(events.map((e) => e.type).slice(0, 2)).toEqual([4, 2]);
    await until('the late row', () => JSON.stringify(events).includes('"li"'));
    await tick();
    provider.stop();
    const json = JSON.stringify(events);
    expect(json).toContain('CONTROL_TEXT');
    expect(json).toContain('"li"');
    expect(json).not.toMatch(/SNAP_SECRET|TITLE_SECRET|LATE_SECRET|BLOCKED_SECRET|IFRAME_SECRET/);
    expect(errors).toEqual([]);
  });

  it('a sliced mutation batch: parts in later tasks, every row once, masked, changes between parts included', async () => {
    page(10);
    const { provider, events, errors } = harness();
    provider.start({} as never);
    await until('the FullSnapshot', () => events.some((e) => e.type === 2));
    const before = events.length;
    const list = document.getElementById('list') as HTMLElement;
    list.insertAdjacentHTML(
      'beforeend',
      Array.from(
        { length: 300 },
        (_, i) => `<li class="row" data-n="${i}">MUT_SECRET_${i}</li>`,
      ).join(''),
    );
    await Promise.resolve(); // the observer callback: the walk starts, and stops at the budget
    // between parts: a pending row is blocked, another one's text changes, an iframe arrives with content
    list.lastElementChild?.setAttribute('class', 'bugsee-block');
    const second = list.children[20] as HTMLElement;
    if (second.firstChild) second.firstChild.textContent = 'CHANGED_SECRET';
    list.insertAdjacentHTML('beforeend', '<li><iframe id="g"></iframe></li>');
    const g = (document.getElementById('g') as HTMLIFrameElement).contentDocument;
    if (g) g.body.innerHTML = '<p>LATE_IFRAME_SECRET</p>';
    await until('all 301 new li', () => rowsAdded(events.slice(before), 'li') >= 301);
    await tick();
    provider.stop();
    const parts = events.slice(before).filter(isMutation);
    expect(parts.length, 'the batch went out in several parts').toBeGreaterThan(2);
    expect(rowsAdded(events.slice(before), 'li'), 'each row once').toBe(301);
    const json = JSON.stringify(events);
    expect(json).not.toMatch(/MUT_SECRET|CHANGED_SECRET|IFRAME_SECRET|SNAP_SECRET/);
    expect(errors).toEqual([]);
  });

  it('nothing of a stopped session reaches the ring: stop in the middle of a pass and of a batch', async () => {
    page(400);
    const { provider, events } = harness();
    provider.start({} as never);
    provider.stop(); // the pass completes at once inside rrweb's stop; the provider's session is already over
    expect(events).toHaveLength(0);

    const second = harness();
    second.provider.start({} as never);
    await until('the FullSnapshot', () => second.events.some((e) => e.type === 2));
    const list = document.getElementById('list') as HTMLElement;
    list.insertAdjacentHTML('beforeend', Array.from({ length: 300 }, () => '<li>x</li>').join(''));
    await Promise.resolve();
    await tick();
    const sent = second.events.length;
    second.provider.stop();
    list.insertAdjacentHTML('beforeend', '<li>AFTER_STOP</li>');
    for (let i = 0; i < 20; i++) await tick();
    expect(second.events.length).toBe(sent);
  });

  it('a blackout in the middle of a batch: nothing until it ends, then a fresh Meta + FullSnapshot', async () => {
    page(10);
    const { provider, events } = harness();
    provider.start({} as never);
    await until('the FullSnapshot', () => events.some((e) => e.type === 2));
    const list = document.getElementById('list') as HTMLElement;
    list.insertAdjacentHTML(
      'beforeend',
      Array.from({ length: 300 }, (_, i) => `<li class="bugsee-unmask">BEFORE_${i}</li>`).join(''),
    );
    await Promise.resolve();
    provider.startBlackout();
    const marked = events.length;
    list.insertAdjacentHTML('beforeend', '<li class="bugsee-unmask">DURING_BLACKOUT</li>');
    for (let i = 0; i < 20; i++) await tick();
    expect(events.length, 'nothing during the blackout').toBe(marked);
    list.lastElementChild?.remove();
    provider.stopBlackout();
    await until('the fresh FullSnapshot', () => events.slice(marked).some((e) => e.type === 2));
    const after = events.slice(marked).map((e) => e.type);
    expect(after.slice(0, 3)).toEqual([5, 4, 2]); // the closing marker, then the new base
    provider.stop();
    expect(JSON.stringify(events)).not.toContain('DURING_BLACKOUT');
  });
});

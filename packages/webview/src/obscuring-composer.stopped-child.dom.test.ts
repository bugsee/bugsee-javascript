// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #1000: a frame runs its own copy of the script, and that copy is stopped while the document stays. A parent that can read the
// document must take the frame over then, not at whatever next makes it reconcile; one that cannot must mask the frame whole.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const settle = () => new Promise((r) => setTimeout(r, 400));
type Area = { type: string; top: number; left: number; bottom: number; right: number };
/** The frame's own box: masked WHOLE. */
const whole = { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 };
const isWhole = (a: Area) => a.top === whole.top && a.bottom === whole.bottom;

const password = (into: Document, top: number) => {
  const field = into.body.appendChild(into.createElement('input'));
  field.type = 'password';
  field.getBoundingClientRect = () =>
    ({ top, left: 20, bottom: top + 30, right: 120, width: 100, height: 30 }) as DOMRect;
  return field;
};

/** A top composer over one frame holding one password field, and (`script()`) a script of the frame's own. */
const page = (opts: { readable?: boolean; maskSilentFrames?: boolean } = {}) => {
  const published: Area[][] = [];
  const parent = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    ...(opts.maskSilentFrames ? { maskSilentFrames: true } : {}),
    onCompose: (areas) => void published.push(areas as never),
  });
  made.push(parent);
  parent.start();
  const frame = document.body.appendChild(document.createElement('iframe'));
  frame.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(frame, 'offsetWidth', { value: 300 });
  Object.defineProperty(frame, 'offsetHeight', { value: 300 });
  const inner = frame.contentDocument as Document;
  const real = frame.contentWindow as Window;
  /** What the parent holds as the frame's window: the real one, or one it cannot read through (another origin). */
  let source: object = real;
  if (opts.readable === false) {
    source = {
      parent: window,
      get document(): Document {
        throw new Error('cross-origin');
      },
    };
    Object.defineProperty(frame, 'contentWindow', { value: source, configurable: true });
    Object.defineProperty(frame, 'contentDocument', { get: () => null, configurable: true });
  }
  password(inner, 10);
  const send = (data: unknown) => {
    const event = new MessageEvent('message', { data });
    Object.defineProperty(event, 'source', { value: source });
    window.dispatchEvent(event);
  };
  const script = () => {
    const heard = new Map<string, (e: unknown) => void>();
    const sent: unknown[] = [];
    // no `selfWindow`: the frame's OWN script. jsdom gives a posted message no `source`, so the post to the parent is made by hand
    const own = createObscuringComposer({
      document: inner as never,
      window: {
        addEventListener: (t: string, l: (e: unknown) => void, c?: boolean) => {
          heard.set(t, l);
          real.addEventListener(t, l as EventListener, c);
        },
        removeEventListener: (t: string, l: (e: unknown) => void, c?: boolean) =>
          real.removeEventListener(t, l as EventListener, c),
        dispatchEvent: (e: Event) => real.dispatchEvent(e),
        getComputedStyle: real.getComputedStyle.bind(real),
        parent: {
          postMessage: (data: unknown) => {
            sent.push(data);
            queueMicrotask(() => send(data));
          },
        },
      } as never,
      isTopFrame: false,
    });
    made.push(own);
    own.start();
    return { own, heard, sent };
  };
  const last = () => published.at(-1) ?? [];
  const fields = () => last().filter((a) => a.type === 'text' && !isWhole(a)).length;
  return { parent, inner, send, script, published, last, fields };
};

describe('a frame whose own script is stopped, the parent able to read it (#1000)', () => {
  it('is read by the parent from then on, with nothing else happening in the parent, and no mask of the whole frame on the way', async () => {
    const { inner, script, published, fields } = page();
    const { own } = script();
    await settle();
    expect(fields()).toBe(1);
    const from = published.length;
    own.stop();
    password(inner, 100); // nobody in the frame watches any more
    await settle();
    expect(fields()).toBe(2);
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });

  it('CONTROL: without the takeover, any change in the parent finds it (the harness reads the frame)', async () => {
    const { inner, script, fields } = page();
    const { own } = script();
    await settle();
    own.stop();
    password(inner, 100);
    document.body.appendChild(document.createElement('div'));
    await settle();
    expect(fields()).toBe(2);
  });
});

describe('the whole SDK stops (#1000, condition 1)', () => {
  it.each([
    'parent first',
    'children first',
  ])('%s, in one turn: nothing is published after the parent stopped, and nothing masks a whole frame', async (order) => {
    const { parent, script, published } = page();
    const { own } = script();
    await settle();
    const from = published.length;
    const stops = [() => parent.stop(), () => own.stop()];
    for (const stop of order === 'parent first' ? stops : stops.reverse()) stop();
    const atStop = published.length;
    await settle(); // the farewell arrives at a stopped parent
    expect(published.length).toBe(atStop);
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });

  it('children first, the parent a turn later: the frame is taken over, never masked whole', async () => {
    const { parent, script, published } = page();
    const { own } = script();
    await settle();
    const from = published.length;
    own.stop();
    await settle();
    parent.stop();
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });
});

describe('the frame script stops and starts again in the same document (#1000, condition 2)', () => {
  it.each([
    ['in one turn', false],
    ['after the parent has taken over', true],
  ])('%s: no mask of the whole frame stays, and the frame is read once', async (_name, later) => {
    const { inner, script, last, fields } = page();
    const first = script();
    await settle();
    first.own.stop();
    if (later) await settle();
    script();
    await settle();
    expect(last().filter(isWhole)).toEqual([]);
    expect(fields()).toBe(1);
    password(inner, 100); // the new script watches
    await settle();
    expect(last().filter(isWhole)).toEqual([]);
    expect(fields()).toBe(2);
  });
});

describe('a farewell from a real pagehide (#1000, condition 3)', () => {
  it('takes nothing over: the leaving document still has its script, and the frame is masked whole as before', async () => {
    const { script, last, fields } = page();
    const { heard } = script();
    await settle();
    heard.get('pagehide')?.({ type: 'pagehide', isTrusted: true });
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
    expect(fields()).toBe(0);
  });
});

describe('a frame taken over, then navigating (#1000, condition 4; needs #965)', () => {
  it('stays masked whole while the new document has not painted, having listed a field', async () => {
    const { inner, send, script, last } = page();
    const { own } = script();
    await settle();
    own.stop();
    await settle();
    // the new document's own script, its first report before the first paint
    const stamped = inner as unknown as Record<symbol, unknown>;
    stamped[Symbol.for('__bugsee_frame_script')] = () => true;
    send({ __bugsee_secure_bubble: 1, areas: [], n: 'next-document', q: 1, h: 1, u: 1 });
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
  });
});

// After #965 the parent's own read of the document is named by the document object, the child's report by the script's instance, so
// the takeover is not recognised as the same document: where no paint entry is made (WebKit: neither text nor image; Chromium: a
// hidden, off-screen or zero-size frame) the read says `u: 1` and the frame stays whole up to about 500 ms longer. To write on #965:
// on a farewell for the SAME document, record it as the one heard before reconciling.
describe('a takeover of a document that made no paint entry (#1000 with #965)', () => {
  it.todo('lifts at once, the document being the one the stopped script reported');
});

// What the parent does TODAY where it cannot take over. The #1000 fix changes both to a mask of the whole frame (fail closed): these
// two expectations are to be turned around with it.
describe('a stopped frame the parent cannot take over: today (#1000, condition 5)', () => {
  it.each([
    ['of another origin', { readable: false }],
    ['under maskSilentFrames', { maskSilentFrames: true }],
  ])('%s: its last rects stay, whatever the frame shows since', async (_name, opts) => {
    const { inner, script, last, fields } = page(opts);
    const { own } = script();
    await settle();
    expect(fields()).toBe(1);
    own.stop();
    password(inner, 100);
    document.body.appendChild(document.createElement('div')); // even when the parent looks again
    await settle();
    expect(fields()).toBe(1);
    expect(last().filter(isWhole)).toEqual([]);
  });
});

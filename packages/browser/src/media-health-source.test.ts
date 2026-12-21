import type { BlackoutGate, BreadcrumbInput, OptionsContainer } from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createMediaHealthProvider,
  createMediaHealthSource,
  mediaHealthSourceFor,
} from './media-health-source';

function fakeDoc() {
  const listeners = new Map<string, Set<(event: never) => void>>();
  const opts = new Map<string, unknown>();
  return {
    addEventListener(type: string, l: (event: never) => void, o?: unknown) {
      const set = listeners.get(type) ?? new Set();
      set.add(l);
      listeners.set(type, set);
      opts.set(type, o);
    },
    removeEventListener(type: string, l: (event: never) => void, o?: unknown) {
      if (opts.get(type) === true && o !== true) return;
      listeners.get(type)?.delete(l);
    },
    emit(type: string, event: unknown) {
      for (const l of [...(listeners.get(type) ?? [])]) l(event as never);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
    opt: (type: string) => opts.get(type),
  };
}

function fakeScheduler() {
  let tick: (() => void) | undefined;
  let active = 0;
  return {
    setInterval: vi.fn((cb: () => void, _ms?: number) => {
      tick = cb;
      active += 1;
      return 7;
    }),
    clearInterval: vi.fn(() => {
      tick = undefined;
      active -= 1;
    }),
    fire: () => tick?.(),
    active: () => active,
  };
}

interface Quality {
  droppedVideoFrames: number;
  totalVideoFrames: number;
}
const video = (over: Record<string, unknown> = {}) => {
  const quality: Quality = { droppedVideoFrames: 0, totalVideoFrames: 0 };
  const el = {
    tagName: 'VIDEO',
    id: 'player',
    paused: false,
    ended: false,
    currentSrc: 'https://cdn.example.com/v.mp4?token=SECRETTOKEN123456&x=1',
    currentTime: 12.34,
    readyState: 3,
    networkState: 2,
    error: null as unknown,
    getAttribute: (n: string) => (n === 'class' ? 'hero' : null),
    closest: () => null,
    getVideoPlaybackQuality: () => ({ ...quality }),
    ...over,
  };
  return { el, quality };
};

function setup(options: { now?: () => number } = {}) {
  const doc = fakeDoc();
  const scheduler = fakeScheduler();
  const source = createMediaHealthSource({ document: doc, scheduler, ...options });
  const crumbs: BreadcrumbInput[] = [];
  source.on('breadcrumb', (c) => crumbs.push(c));
  return { doc, scheduler, source, crumbs };
}

const ev = (target: unknown, extra: Record<string, unknown> = {}) => ({
  target,
  isTrusted: true,
  ...extra,
});

describe('media health source', () => {
  it('listens in the capture phase and removes every listener on deactivation', () => {
    const doc = fakeDoc();
    const source = createMediaHealthSource({ document: doc, scheduler: fakeScheduler() });
    const types = ['waiting', 'stalled', 'error', 'playing', 'pause', 'ended', 'emptied'];
    for (const t of types) expect(doc.count(t)).toBe(0);
    const off = source.on('breadcrumb', () => {});
    for (const t of types) {
      expect(doc.count(t)).toBe(1);
      expect(doc.opt(t)).toBe(true);
    }
    off();
    for (const t of types) expect(doc.count(t)).toBe(0);
  });

  it('records a stall breadcrumb with a sanitized source and a described element', () => {
    const { doc, crumbs } = setup();
    const { el } = video();
    doc.emit('stalled', ev(el));
    expect(crumbs).toHaveLength(1);
    const c = crumbs[0] as BreadcrumbInput;
    expect(c.category).toBe('media.stall');
    expect(c.type).toBe('system');
    expect(c.data).toMatchObject({
      event: 'stalled',
      'view.tag': 'video',
      'view.id': 'player',
      'view.class': 'hero',
      readyState: 3,
      networkState: 2,
      currentTime: 12.3,
    });
    const src = (c.data as { src: string }).src;
    expect(src).toContain('cdn.example.com/v.mp4');
    expect(src).not.toContain('SECRETTOKEN123456');
  });

  it('rounds the playback position to a tenth of a second', () => {
    const { doc, crumbs } = setup();
    doc.emit('waiting', ev(video({ currentTime: 12.36 }).el));
    expect((crumbs[0]?.data as { currentTime: number }).currentTime).toBe(12.4);
  });

  it('describes a stall with its message, level and whether the element was seeking', () => {
    let t = 0;
    const { doc, crumbs } = setup({ now: () => (t += 10_000) });
    doc.emit('waiting', ev(video({ seeking: true }).el));
    doc.emit('stalled', ev(video({ seeking: false }).el));
    doc.emit('waiting', ev(video({ seeking: 'x' }).el));
    expect(crumbs.map((c) => [c.level, c.message])).toEqual([
      ['info', 'Media is waiting for data'],
      ['info', 'Media loading stalled'],
      ['info', 'Media is waiting for data'],
    ]);
    expect(crumbs[0]?.data).toMatchObject({ seeking: true });
    expect(crumbs[1]?.data).toMatchObject({ seeking: false });
    expect(crumbs[2]?.data).not.toHaveProperty('seeking');
  });

  it('words the error without a code name, and omits an empty message', () => {
    const { doc, crumbs } = setup();
    doc.emit('error', ev(video({ error: { code: 99, message: '' } }).el));
    expect(crumbs[0]?.message).toBe('Media error');
    expect(crumbs[0]?.data).not.toHaveProperty('errorMessage');
  });

  it('hides the address of an element with a masked <source> child, but not an unmasked one', () => {
    const { doc, crumbs } = setup();
    const child = (masked: boolean) => ({
      tagName: 'SOURCE',
      closest: (sel: string) => (masked && sel.includes('data-bugsee-hidden') ? {} : null),
      getAttribute: () => null,
    });
    const withChildren = (children: unknown[]) => video({ querySelectorAll: () => children }).el;
    doc.emit('waiting', ev(withChildren([child(false), child(true)])));
    doc.emit('waiting', ev(withChildren([child(false)])));
    doc.emit('waiting', ev(video({ querySelectorAll: undefined }).el));
    doc.emit(
      'waiting',
      ev(
        video({
          querySelectorAll: () => {
            throw new Error('boom');
          },
        }).el,
      ),
    );
    // more children than the scan covers: fail closed
    doc.emit(
      'waiting',
      ev(withChildren([...Array.from({ length: 16 }, () => child(false)), child(false)])),
    );
    const srcs = crumbs.map((c) => (c.data as { src?: string }).src);
    expect(srcs[0]).toBeUndefined();
    expect(srcs[1]).toContain('cdn.example.com');
    expect(srcs[2]).toContain('cdn.example.com');
    expect(srcs[3]).toContain('cdn.example.com');
    expect(srcs[4]).toBeUndefined();
    doc.emit('waiting', ev(withChildren(Array.from({ length: 16 }, () => child(false)))));
    expect((crumbs[5]?.data as { src?: string }).src).toContain('cdn.example.com'); // exactly the scan size is still scanned
  });

  it('works in an XHTML document, whose tag names are lower-case', () => {
    const { doc, crumbs } = setup();
    doc.emit('waiting', ev(video({ tagName: 'video' }).el));
    expect(crumbs).toHaveLength(1);
  });

  it('works for audio elements and ignores other targets and untrusted events', () => {
    const { doc, crumbs } = setup();
    doc.emit(
      'waiting',
      ev({ tagName: 'AUDIO', id: 'a', getAttribute: () => null, closest: () => null }),
    );
    expect(crumbs).toHaveLength(1);
    doc.emit('error', ev({ tagName: 'IMG', getAttribute: () => null, closest: () => null }));
    doc.emit('waiting', ev(null));
    doc.emit('waiting', { target: video().el, isTrusted: false });
    expect(crumbs).toHaveLength(1);
  });

  it('throttles repeated stalls of one element per event, but not other elements or events', () => {
    let t = 1000;
    const { doc, crumbs } = setup({ now: () => t });
    const a = video().el;
    const b = video().el;
    doc.emit('waiting', ev(a));
    doc.emit('waiting', ev(a));
    expect(crumbs).toHaveLength(1);
    doc.emit('waiting', ev(b));
    doc.emit('stalled', ev(a));
    expect(crumbs).toHaveLength(3);
    t += 5000;
    doc.emit('waiting', ev(a));
    expect(crumbs).toHaveLength(4);
  });

  it('drops events of a masked element entirely (mask selector, sensitive and replay-block markers)', () => {
    const { doc, crumbs, scheduler } = setup();
    doc.emit(
      'waiting',
      ev(video({ closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null) }).el),
    );
    doc.emit(
      'error',
      ev(video({ closest: (s: string) => (s.includes('bugsee-block') ? {} : null) }).el),
    );
    expect(crumbs).toEqual([]);
    const m = video({ closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null) });
    doc.emit('playing', ev(m.el));
    expect(scheduler.setInterval).not.toHaveBeenCalled();
  });

  it('records a MediaError with its code name and a sanitized message', () => {
    const { doc, crumbs } = setup();
    const { el } = video({
      error: { code: 4, message: 'Failed https://x.example.com/a?token=SECRETTOKEN123456' },
    });
    doc.emit('error', ev(el));
    const c = crumbs[0] as BreadcrumbInput;
    expect(c.category).toBe('media.error');
    expect(c.level).toBe('error');
    expect(c.data).toMatchObject({ code: 4, codeName: 'MEDIA_ERR_SRC_NOT_SUPPORTED' });
    expect(JSON.stringify(c)).not.toContain('SECRETTOKEN123456');
    expect(c.message).toContain('MEDIA_ERR_SRC_NOT_SUPPORTED');
  });

  it('sanitizes credentials embedded in the MediaError message text', () => {
    const { doc, crumbs } = setup();
    doc.emit(
      'error',
      ev(
        video({
          error: {
            code: 3,
            message: 'Format error loading https://bob:HUNTER2PW@cdn.example.com/x.mp4',
          },
        }).el,
      ),
    );
    expect(JSON.stringify(crumbs)).not.toContain('HUNTER2PW');
    expect((crumbs[0]?.data as { errorMessage?: string }).errorMessage).toContain(
      'cdn.example.com',
    );
  });

  it('ignores the error an app causes by clearing the source on purpose', () => {
    const { doc, crumbs } = setup();
    for (const blank of ['']) {
      doc.emit(
        'error',
        ev(
          video({ error: { code: 4 }, getAttribute: (n: string) => (n === 'src' ? blank : null) })
            .el,
        ),
      );
    }
    expect(crumbs).toEqual([]);
    // a whitespace-only attribute is a real (failed) load, and an ABSENT attribute (a <source>-fed element) is too
    doc.emit('error', ev(video({ error: { code: 4 }, getAttribute: () => '  ' }).el));
    expect(crumbs).toHaveLength(1);
    crumbs.length = 0;
    doc.emit('error', ev(video({ error: { code: 3 } }).el));
    expect(crumbs).toHaveLength(1);
  });

  it('reports a failing <source> child against its parent media element, with the child address', () => {
    const { doc, crumbs } = setup();
    const parent = video({ currentSrc: '' }).el;
    const child = {
      tagName: 'SOURCE',
      src: 'https://cdn.example.com/a.webm?token=SECRETTOKEN123456',
      parentElement: parent,
      getAttribute: (n: string) => (n === 'src' ? 'https://cdn.example.com/a.webm' : null),
      closest: () => null,
    };
    doc.emit('error', ev(child));
    const c = crumbs[0] as BreadcrumbInput;
    expect(c.category).toBe('media.error');
    expect(c.data).toMatchObject({ 'view.tag': 'video', 'view.id': 'player' });
    expect((c.data as { src: string }).src).toContain('a.webm');
    expect(JSON.stringify(c)).not.toContain('SECRETTOKEN123456');
    // orphan, non-media parent, masked parent and masked child are all ignored
    doc.emit('error', ev({ ...child, parentElement: null }));
    doc.emit('error', ev({ ...child, parentElement: { tagName: 'DIV' } }));
    doc.emit(
      'error',
      ev({ ...child, closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null) }),
    );
    doc.emit(
      'error',
      ev({
        ...child,
        parentElement: video({
          closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null),
        }).el,
      }),
    );
    // a <source> only counts for `error`
    doc.emit('waiting', ev(child));
    expect(crumbs).toHaveLength(1);
  });

  it('reports only the LAST failing <source>: an earlier one is a candidate the browser skips', () => {
    const { doc, crumbs } = setup();
    const parent = video({ currentSrc: '' }).el;
    const candidate = (over: Record<string, unknown>) => ({
      tagName: 'SOURCE',
      src: 'https://cdn.example.com/a.webm',
      parentElement: parent,
      getAttribute: (n: string) => (n === 'src' ? 'https://cdn.example.com/a.webm' : null),
      closest: () => null,
      ...over,
    });
    const later = candidate({});
    doc.emit('error', ev(candidate({ nextElementSibling: later })));
    // a non-source node in between does not hide the later candidate
    doc.emit(
      'error',
      ev(candidate({ nextElementSibling: { tagName: 'TRACK', nextElementSibling: later } })),
    );
    expect(crumbs).toEqual([]);
    // the last candidate (only non-source siblings after it) is the real failure
    doc.emit(
      'error',
      ev(candidate({ nextElementSibling: { tagName: 'TRACK', nextElementSibling: null } })),
    );
    doc.emit('error', ev(candidate({ nextElementSibling: undefined })));
    expect(crumbs).toHaveLength(2);
    // an endless sibling chain is bounded, and a throwing sibling read does not raise
    const loop: { tagName: string; nextElementSibling?: unknown } = { tagName: 'TRACK' };
    loop.nextElementSibling = loop;
    expect(() => doc.emit('error', ev(candidate({ nextElementSibling: loop })))).not.toThrow();
    expect(crumbs).toHaveLength(3);
  });

  it('walks a long sibling chain to find a later source, and ignores a later source with no src', () => {
    const { doc, crumbs } = setup();
    const parent = video({ currentSrc: '' }).el;
    const source = (src: string | null, next: unknown) => ({
      tagName: 'SOURCE',
      src: src ?? '',
      parentElement: parent,
      nextElementSibling: next,
      getAttribute: (n: string) => (n === 'src' ? src : null),
      closest: () => null,
    });
    let chain: unknown = source('https://cdn.example.com/b.webm', null);
    for (let i = 0; i < 10; i++) chain = { tagName: 'TRACK', nextElementSibling: chain };
    doc.emit('error', ev(source('https://cdn.example.com/a.webm', chain)));
    expect(crumbs).toEqual([]);
    // a later <source> with an empty or absent src loads nothing: the first one's failure is the final one
    doc.emit('error', ev(source('https://cdn.example.com/a.webm', source('', null))));
    doc.emit('error', ev(source('https://cdn.example.com/a.webm', source(null, null))));
    expect(crumbs).toHaveLength(2);
  });

  it('looks 64 siblings ahead for a later source, and no further', () => {
    const { doc, crumbs } = setup();
    const parent = video({ currentSrc: '' }).el;
    const make = (next: unknown) => ({
      tagName: 'SOURCE',
      src: 'https://cdn.example.com/a.webm',
      parentElement: parent,
      nextElementSibling: next,
      getAttribute: (n: string) => (n === 'src' ? 'https://cdn.example.com/a.webm' : null),
      closest: () => null,
    });
    const chainTo = (tracks: number) => {
      let node: unknown = make(null);
      for (let i = 0; i < tracks; i++) node = { tagName: 'TRACK', nextElementSibling: node };
      return node;
    };
    doc.emit('error', ev(make(chainTo(63)))); // the later source is the 64th sibling: seen
    expect(crumbs).toEqual([]);
    doc.emit('error', ev(make(chainTo(64)))); // the 65th: out of reach, so reported
    expect(crumbs).toHaveLength(1);
  });

  it('reports nothing for a <source> without a src (its reflected src would be the page)', () => {
    const { doc, crumbs } = setup();
    const parent = video({ currentSrc: '' }).el;
    for (const attr of ['', null]) {
      doc.emit(
        'error',
        ev({
          tagName: 'SOURCE',
          src: 'https://page.example/',
          parentElement: parent,
          getAttribute: () => attr,
          closest: () => null,
        }),
      );
    }
    expect(crumbs).toEqual([]);
  });

  it('never lets a clip cut a secret into an unrecognised shape: oversized text is not reported', () => {
    const { doc, crumbs } = setup();
    const message = `${'x'.repeat(170)} https://bob:HUNTER2PASSWORD@cdn.example.com/x.mp4`;
    doc.emit('error', ev(video({ error: { code: 3, message } }).el));
    expect(JSON.stringify(crumbs)).not.toContain('HUNTER2PA');
    const big = `https://cdn.example.com/${'a'.repeat(2030)}/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl`;
    doc.emit('waiting', ev(video({ currentSrc: big }).el));
    expect(JSON.stringify(crumbs)).not.toContain('eyJzdWIi');
    const huge = `https://cdn.example.com/${'a'.repeat(9000)}`;
    doc.emit('stalled', ev(video({ currentSrc: huge }).el));
    expect(crumbs[2]?.data).not.toHaveProperty('src');
    doc.emit('error', ev(video({ error: { code: 3, message: 'y'.repeat(2500) } }).el));
    expect(crumbs[3]?.data).not.toHaveProperty('errorMessage');
  });

  it('pins the clip lengths: 2048 for the address, 200 for the message, 8192 raw for the address', () => {
    const { doc, crumbs } = setup();
    doc.emit(
      'waiting',
      ev(video({ currentSrc: `https://cdn.example.com/${'a'.repeat(3000)}` }).el),
    );
    expect((crumbs[0]?.data as { src: string }).src).toHaveLength(2048);
    doc.emit('error', ev(video({ error: { code: 3, message: 'x'.repeat(500) } }).el));
    expect((crumbs[1]?.data as { errorMessage: string }).errorMessage).toHaveLength(200);
    const base = 'https://cdn.example.com/';
    doc.emit('stalled', ev(video({ currentSrc: base + 'b'.repeat(8192 - base.length) }).el));
    doc.emit('stalled', ev(video({ currentSrc: base + 'b'.repeat(8193 - base.length) }).el));
    expect(crumbs[2]?.data).toHaveProperty('src');
    expect(crumbs[3]?.data).not.toHaveProperty('src');
  });

  it('keeps a message of exactly the raw cap and drops one a character longer', () => {
    const { doc, crumbs } = setup();
    doc.emit('error', ev(video({ error: { code: 3, message: 'z'.repeat(2000) } }).el));
    doc.emit('error', ev(video({ error: { code: 3, message: 'z'.repeat(2001) } }).el));
    expect(crumbs[0]?.data).toHaveProperty('errorMessage');
    expect(crumbs[1]?.data).not.toHaveProperty('errorMessage');
  });

  it('throttles a repeated stall for the whole 5 s, not a shorter spell', () => {
    let t = 0;
    const { doc, crumbs } = setup({ now: () => t });
    const el = video().el;
    doc.emit('waiting', ev(el));
    t = 4999;
    doc.emit('waiting', ev(el));
    expect(crumbs).toHaveLength(1);
  });

  it('clips a long MediaError message', () => {
    const { doc, crumbs } = setup();
    doc.emit('error', ev(video({ error: { code: 3, message: 'x'.repeat(500) } }).el));
    expect((crumbs[0]?.data as { errorMessage: string }).errorMessage.length).toBeLessThanOrEqual(
      200,
    );
  });

  it('names each MediaError code and tolerates an absent or odd error', () => {
    const { doc, crumbs } = setup();
    for (const code of [1, 2, 3]) doc.emit('error', ev(video({ error: { code } }).el));
    expect(crumbs.map((c) => (c.data as { codeName: string }).codeName)).toEqual([
      'MEDIA_ERR_ABORTED',
      'MEDIA_ERR_NETWORK',
      'MEDIA_ERR_DECODE',
    ]);
    doc.emit('error', ev(video({ error: null }).el));
    doc.emit('error', ev(video({ error: { code: 99, message: 5 } }).el));
    const last = crumbs.slice(-2).map((c) => c.data as Record<string, unknown>);
    expect(last[0]).not.toHaveProperty('code');
    expect(last[1]).toMatchObject({ code: 99 });
    expect(last[1]).not.toHaveProperty('codeName');
    expect(last[1]).not.toHaveProperty('errorMessage');
  });

  it('never exposes blob:, data: or oversized sources', () => {
    const { doc, crumbs } = setup();
    doc.emit('waiting', ev(video({ currentSrc: 'blob:https://a.example.com/uuid-1' }).el));
    doc.emit('stalled', ev(video({ currentSrc: 'data:video/mp4;base64,AAAA' }).el));
    doc.emit('stalled', ev(video({ currentSrc: '', src: 'https://a.example.com/x.mp4' }).el));
    doc.emit('stalled', ev(video({ currentSrc: '', src: undefined }).el));
    doc.emit('stalled', ev(video({ currentSrc: `https://a.example.com/${'a'.repeat(5000)}` }).el));
    const srcs = crumbs.map((c) => (c.data as { src?: string }).src);
    expect(srcs[0]).toBe('blob:');
    expect(srcs[1]).toMatch(/^data:/);
    expect(srcs[1]).not.toContain('AAAA');
    expect(srcs[2]).toContain('x.mp4');
    expect(srcs[3]).toBeUndefined();
    expect((srcs[4] as string).length).toBeLessThanOrEqual(2048);
  });

  it('survives hostile elements', () => {
    const { doc, crumbs } = setup();
    const hostile = {
      get tagName(): string {
        throw new Error('boom');
      },
    };
    expect(() => doc.emit('waiting', ev(hostile))).not.toThrow();
    const hostileSrc = video().el;
    Object.defineProperty(hostileSrc, 'currentSrc', {
      get() {
        throw new Error('boom');
      },
    });
    doc.emit('waiting', ev(hostileSrc));
    expect((crumbs[0]?.data as { src?: string }).src).toBeUndefined();
  });

  describe('dropped-frame sampling', () => {
    it('samples only while a video plays, and reports a drop burst as a delta', () => {
      const { doc, crumbs, scheduler } = setup();
      const { el, quality } = video();
      quality.droppedVideoFrames = 100;
      quality.totalVideoFrames = 1000;
      doc.emit('playing', ev(el));
      expect(scheduler.setInterval).toHaveBeenCalledTimes(1);
      expect(
        (scheduler.setInterval.mock.calls[0] as unknown as [unknown, number] | undefined)?.[1],
      ).toBe(5000);
      quality.droppedVideoFrames = 130;
      quality.totalVideoFrames = 1150;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
      const c = crumbs[0] as BreadcrumbInput;
      expect(c.category).toBe('media.dropped-frames');
      expect(c.message).toBe('Video dropped 30 of 150 frames');
      expect(c.level).toBe('warning');
      expect(c.data).toMatchObject({
        dropped: 30,
        total: 150,
        droppedTotal: 130,
        totalTotal: 1150,
        'view.tag': 'video',
      });
      // a healthy interval is silent
      quality.droppedVideoFrames = 131;
      quality.totalVideoFrames = 1300;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
    });

    it('stays silent below the frame and ratio thresholds', () => {
      const { doc, crumbs, scheduler } = setup();
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      quality.droppedVideoFrames = 4; // under the absolute minimum
      quality.totalVideoFrames = 10;
      scheduler.fire();
      quality.droppedVideoFrames = 14; // 10 of 1000: under 10%
      quality.totalVideoFrames = 1010;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 34; // 20 of 300 (6.7%): still under 10%
      quality.totalVideoFrames = 1310;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 44; // exactly 10 of 100 (10%): reported
      quality.totalVideoFrames = 1410;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
      quality.droppedVideoFrames = 60; // frames dropped while none were counted: not a rate
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
    });

    it('treats a counter reset (new source) as a new baseline, and survives bad readings', () => {
      const { doc, crumbs, scheduler } = setup();
      const { el, quality } = video();
      quality.droppedVideoFrames = 500;
      quality.totalVideoFrames = 5000;
      doc.emit('playing', ev(el));
      quality.droppedVideoFrames = 2;
      quality.totalVideoFrames = 50;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 22;
      quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
      (el as { getVideoPlaybackQuality: unknown }).getVideoPlaybackQuality = () => ({
        droppedVideoFrames: Number.NaN,
        totalVideoFrames: 'x',
      });
      expect(() => scheduler.fire()).not.toThrow();
      (el as { getVideoPlaybackQuality: unknown }).getVideoPlaybackQuality = () => {
        throw new Error('boom');
      };
      expect(() => scheduler.fire()).not.toThrow();
      (el as { getVideoPlaybackQuality: unknown }).getVideoPlaybackQuality = undefined;
      expect(() => scheduler.fire()).not.toThrow();
      expect(crumbs).toHaveLength(1);
    });

    it('does not track audio, nor a video without getVideoPlaybackQuality', () => {
      const { doc, scheduler } = setup();
      doc.emit('playing', ev({ tagName: 'AUDIO', getAttribute: () => null, closest: () => null }));
      doc.emit('playing', ev(video({ getVideoPlaybackQuality: undefined }).el));
      expect(scheduler.setInterval).not.toHaveBeenCalled();
    });

    it('stops the timer when the last video pauses, ends, empties or errors', () => {
      for (const stop of ['pause', 'ended', 'emptied', 'error']) {
        const { doc, scheduler } = setup();
        const a = video().el;
        const b = video().el;
        doc.emit('playing', ev(a));
        doc.emit('playing', ev(a)); // already tracked: no second entry
        doc.emit('playing', ev(b));
        expect(scheduler.setInterval).toHaveBeenCalledTimes(1);
        doc.emit(stop, ev(a));
        expect(scheduler.active()).toBe(1);
        doc.emit(stop, ev(b));
        expect(scheduler.active()).toBe(0);
        doc.emit(stop, ev(b)); // untracking twice is harmless
        expect(scheduler.clearInterval).toHaveBeenCalledTimes(1);
      }
    });

    it('drops a video that ended without an event when sampled', () => {
      const { doc, scheduler } = setup();
      const { el } = video();
      doc.emit('playing', ev(el));
      el.ended = true;
      scheduler.fire();
      expect(scheduler.active()).toBe(0);
    });

    it('drops a video that paused without an event when sampled, and stops the timer', () => {
      const { doc, scheduler } = setup();
      const { el } = video();
      doc.emit('playing', ev(el));
      el.paused = true;
      scheduler.fire();
      expect(scheduler.active()).toBe(0);
    });

    it('does not report a video while it is masked, and resumes when it is unmasked', () => {
      const { doc, scheduler, crumbs } = setup();
      let masked = false;
      const { el, quality } = video({
        closest: (s: string) => (masked && s.includes('data-bugsee-hidden') ? {} : null),
      });
      doc.emit('playing', ev(el));
      masked = true;
      quality.droppedVideoFrames = 50;
      quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      expect(scheduler.active()).toBe(1); // still tracked
      masked = false;
      quality.totalVideoFrames = 200; // a healthy interval after the mask lifts: the masked drops are not folded in
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 100;
      quality.totalVideoFrames = 300;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
      expect(crumbs[0]?.data).toMatchObject({ dropped: 50, total: 100 });
    });

    it('samples a video that kept playing across a stop and start of the source', () => {
      const doc = fakeDoc();
      const scheduler = fakeScheduler();
      const source = createMediaHealthSource({ document: doc, scheduler });
      const off = source.on('breadcrumb', () => {});
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      off();
      const crumbs: BreadcrumbInput[] = [];
      source.on('breadcrumb', (c) => crumbs.push(c));
      doc.emit('playing', ev(el)); // the element never paused: its `playing` after re-activation must track again
      quality.droppedVideoFrames = 50;
      quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
    });

    it('samples a video again after it paused and resumed', () => {
      const { doc, scheduler, crumbs } = setup();
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      doc.emit('pause', ev(el));
      doc.emit('playing', ev(el));
      expect(scheduler.setInterval).toHaveBeenCalledTimes(2);
      quality.droppedVideoFrames = 50;
      quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
    });

    describe('discovery of videos already playing', () => {
      const withDoc = (videos: unknown[]) => {
        const doc = { ...fakeDoc(), querySelectorAll: vi.fn(() => videos) };
        const scheduler = fakeScheduler();
        const source = createMediaHealthSource({ document: doc, scheduler });
        const crumbs: BreadcrumbInput[] = [];
        source.on('breadcrumb', (c) => crumbs.push(c));
        return { doc, scheduler, crumbs };
      };
      it('samples a video that was playing before activation', () => {
        const a = video();
        const { doc, scheduler, crumbs } = withDoc([a.el]);
        expect(doc.querySelectorAll).toHaveBeenCalledWith('video');
        a.quality.droppedVideoFrames = 50;
        a.quality.totalVideoFrames = 100;
        scheduler.fire();
        expect(crumbs).toHaveLength(1);
      });
      it('skips paused, ended, not-yet-ready, masked and throwing videos', () => {
        const masked = video({
          closest: (s: string) => (s.includes('data-bugsee-hidden') ? {} : null),
        }).el;
        const hostile = {
          get paused(): boolean {
            throw new Error('boom');
          },
        };
        const { scheduler } = withDoc([
          video({ paused: true }).el,
          video({ paused: undefined }).el,
          video({ ended: true }).el,
          video({ readyState: 2 }).el,
          video({ readyState: undefined }).el,
          masked,
          hostile,
        ]);
        expect(scheduler.setInterval).not.toHaveBeenCalled();
      });
      it('tolerates a document without querySelectorAll or one that throws, and bounds the scan', () => {
        const doc = fakeDoc();
        const scheduler = fakeScheduler();
        createMediaHealthSource({ document: doc, scheduler }).on('breadcrumb', () => {});
        expect(scheduler.setInterval).not.toHaveBeenCalled();
        const thrower = {
          ...fakeDoc(),
          querySelectorAll: () => {
            throw new Error('boom');
          },
        };
        expect(() =>
          createMediaHealthSource({ document: thrower, scheduler }).on('breadcrumb', () => {}),
        ).not.toThrow();
        const many = Array.from({ length: 100 }, () => video().el);
        const probe = { ...many[0] } as { getVideoPlaybackQuality: () => unknown };
        let reads = 0;
        const counted = many.map((m) => ({
          ...m,
          getVideoPlaybackQuality: () => {
            reads += 1;
            return probe.getVideoPlaybackQuality();
          },
        }));
        withDoc(counted);
        expect(reads).toBeLessThanOrEqual(8); // only the tracked cap is baselined
        let inspected = 0;
        withDoc(
          Array.from({ length: 100 }, () => ({
            get paused() {
              inspected += 1;
              return true;
            },
          })),
        );
        expect(inspected).toBe(32); // the scan itself is bounded
      });
    });

    it('only re-baselines the sample after a rebaseline (a blackout overlapped the interval)', () => {
      const doc = fakeDoc();
      const scheduler = fakeScheduler();
      const source = createMediaHealthSource({ document: doc, scheduler }) as ReturnType<
        typeof createMediaHealthSource
      > & { rebaseline(): void };
      const crumbs: BreadcrumbInput[] = [];
      source.on('breadcrumb', (c) => crumbs.push(c));
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      source.rebaseline();
      quality.droppedVideoFrames = 50;
      quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 100;
      quality.totalVideoFrames = 200;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
      expect(crumbs[0]?.data).toMatchObject({ dropped: 50, total: 100 });
      // a video that starts after a rebaseline belongs to the new epoch: its first interval is reported
      source.rebaseline();
      const later = video();
      doc.emit('playing', ev(later.el));
      later.quality.droppedVideoFrames = 50;
      later.quality.totalVideoFrames = 100;
      scheduler.fire();
      expect(crumbs).toHaveLength(2);
      // a video that played before, paused, and resumes after a rebaseline starts a fresh interval too
      doc.emit('pause', ev(el));
      source.rebaseline();
      doc.emit('playing', ev(el));
      quality.droppedVideoFrames = 200;
      quality.totalVideoFrames = 300;
      scheduler.fire();
      expect(crumbs).toHaveLength(3);
    });

    it('skips the next interval after EACH rebaseline, including a begin and an end within one interval', () => {
      const doc = fakeDoc();
      const scheduler = fakeScheduler();
      const source = createMediaHealthSource({ document: doc, scheduler }) as ReturnType<
        typeof createMediaHealthSource
      > & { rebaseline(): void };
      const crumbs: BreadcrumbInput[] = [];
      source.on('breadcrumb', (c) => crumbs.push(c));
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      let dropped = 0;
      let total = 0;
      const burst = () => {
        dropped += 50;
        total += 100;
        quality.droppedVideoFrames = dropped;
        quality.totalVideoFrames = total;
        scheduler.fire();
      };
      source.rebaseline(); // a blackout begins
      burst();
      expect(crumbs).toHaveLength(0);
      source.rebaseline(); // and ends, in a later interval
      burst();
      expect(crumbs).toHaveLength(0);
      burst(); // no transition: reported
      expect(crumbs).toHaveLength(1);
      source.rebaseline(); // begin and end inside one interval
      source.rebaseline();
      burst();
      expect(crumbs).toHaveLength(1);
      burst();
      expect(crumbs).toHaveLength(2);
    });

    it('reports exactly the minimum burst and not one frame less', () => {
      const { doc, crumbs, scheduler } = setup();
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      quality.droppedVideoFrames = 4;
      quality.totalVideoFrames = 40;
      scheduler.fire();
      expect(crumbs).toEqual([]);
      quality.droppedVideoFrames = 9; // 5 of 50: both thresholds met exactly
      quality.totalVideoFrames = 90;
      scheduler.fire();
      expect(crumbs).toHaveLength(1);
    });

    it('caps the sampled videos', () => {
      const { doc, scheduler, crumbs } = setup();
      const all = Array.from({ length: 12 }, () => video());
      for (const v of all) doc.emit('playing', ev(v.el));
      for (const v of all) {
        v.quality.droppedVideoFrames = 50;
        v.quality.totalVideoFrames = 100;
      }
      scheduler.fire();
      expect(crumbs).toHaveLength(8);
    });

    it('does not hold the element: a collected video is dropped from the sample set', () => {
      const dead = new Set<unknown>();
      class FakeRef {
        readonly target: unknown;
        constructor(target: unknown) {
          this.target = target;
        }
        deref() {
          return dead.has(this.target) ? undefined : this.target;
        }
      }
      vi.stubGlobal('WeakRef', FakeRef);
      try {
        const { doc, scheduler, crumbs } = setup();
        const { el, quality } = video();
        doc.emit('playing', ev(el));
        dead.add(el);
        quality.droppedVideoFrames = 50;
        quality.totalVideoFrames = 100;
        scheduler.fire();
        expect(crumbs).toEqual([]);
        expect(scheduler.active()).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('skips sampling (events still work) where WeakRef is unavailable', () => {
      vi.stubGlobal('WeakRef', undefined);
      try {
        const { doc, scheduler, crumbs } = setup();
        doc.emit('playing', ev(video().el));
        expect(scheduler.setInterval).not.toHaveBeenCalled();
        doc.emit('waiting', ev(video().el));
        expect(crumbs).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('clears the timer and the tracked set on deactivation', () => {
      const doc = fakeDoc();
      const scheduler = fakeScheduler();
      const source = createMediaHealthSource({ document: doc, scheduler });
      const off = source.on('breadcrumb', () => {});
      doc.emit('playing', ev(video().el));
      expect(scheduler.active()).toBe(1);
      off();
      expect(scheduler.active()).toBe(0);
      // re-activation starts clean: the old video is no longer sampled
      const crumbs: BreadcrumbInput[] = [];
      source.on('breadcrumb', (c) => crumbs.push(c));
      scheduler.fire();
      expect(crumbs).toEqual([]);
    });
  });
});

describe('default timers', () => {
  it('samples on the global interval when no scheduler is injected, and clears it when idle', () => {
    vi.useFakeTimers();
    try {
      const doc = fakeDoc();
      const source = createMediaHealthSource({ document: doc });
      const crumbs: BreadcrumbInput[] = [];
      source.on('breadcrumb', (c) => crumbs.push(c));
      const { el, quality } = video();
      doc.emit('playing', ev(el));
      quality.droppedVideoFrames = 50;
      quality.totalVideoFrames = 100;
      vi.advanceTimersByTime(5000);
      expect(crumbs).toHaveLength(1);
      doc.emit('pause', ev(el));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mediaHealthSourceFor', () => {
  it('returns undefined without a listenable document, and shares one source through the carrier', () => {
    expect(mediaHealthSourceFor(undefined)).toBeUndefined();
    expect(mediaHealthSourceFor({})).toBeUndefined();
    const carrier = {};
    const doc = fakeDoc();
    const a = mediaHealthSourceFor(doc, { carrier });
    expect(a).toBeDefined();
    expect(mediaHealthSourceFor(doc, { carrier })).toBe(a);
  });

  it('hands the injected scheduler to the source', () => {
    const doc = fakeDoc();
    const scheduler = fakeScheduler();
    const source = mediaHealthSourceFor(doc, { carrier: {}, scheduler });
    source?.on('breadcrumb', () => {});
    doc.emit('playing', ev(video().el));
    expect(scheduler.setInterval).toHaveBeenCalledTimes(1);
  });

  it('reports a hostile document and returns undefined', () => {
    const onError = vi.fn();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );
    expect(mediaHealthSourceFor(hostile, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });
});

describe('media health provider', () => {
  function rig(blackout?: BlackoutGate) {
    const doc = fakeDoc();
    const scheduler = fakeScheduler();
    const source = createMediaHealthSource({ document: doc, scheduler });
    const sink: BreadcrumbInput[] = [];
    let now = 0;
    const provider = createMediaHealthProvider(
      source,
      (c) => sink.push(c),
      blackout,
      () => now,
    );
    return { doc, source, sink, provider, setNow: (n: number) => (now = n) };
  }

  it('is gated by captureBreadcrumbs and forwards while started, nothing after stop', () => {
    const { doc, sink, provider } = rig();
    expect(provider.controllingOption).toBe(BugseeOption.CaptureBreadcrumbs);
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(0); // no listener before start
    provider.start({} as OptionsContainer);
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(1);
    provider.stop();
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(1);
  });

  it('drops breadcrumbs during a blackout', () => {
    let on = true;
    const { doc, sink, provider } = rig({ isActive: () => on, onChange: () => () => {} });
    provider.start({} as OptionsContainer);
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(0);
    on = false;
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(1);
  });

  it('caps the volume per window and reports how many were suppressed on the next', () => {
    const { doc, sink, provider, setNow } = rig();
    provider.start({} as OptionsContainer);
    for (let i = 0; i < 25; i++) doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(20);
    setNow(10_000);
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(21);
    expect((sink[20]?.data as { suppressed?: number }).suppressed).toBe(5);
    expect(sink[0]?.data).not.toHaveProperty('suppressed');
  });

  it('opens the first window at its own start, not at zero', () => {
    const { doc, sink, provider, setNow } = rig();
    provider.start({} as OptionsContainer);
    setNow(5000);
    for (let i = 0; i < 20; i++) doc.emit('waiting', ev(video().el));
    setNow(12_000); // 7 s into the window that opened at 5 s
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(20);
  });

  it('reports the suppressed count once, not on every later crumb', () => {
    const { doc, sink, provider, setNow } = rig();
    provider.start({} as OptionsContainer);
    for (let i = 0; i < 25; i++) doc.emit('waiting', ev(video().el));
    setNow(10_000);
    doc.emit('waiting', ev(video().el));
    doc.emit('waiting', ev(video().el));
    expect((sink[20]?.data as { suppressed?: number }).suppressed).toBe(5);
    expect(sink[21]?.data).not.toHaveProperty('suppressed');
  });

  it('applies the address veto to the source and drops the error text it can quote', () => {
    const doc = fakeDoc();
    const source = createMediaHealthSource({ document: doc, scheduler: fakeScheduler() });
    const sink: BreadcrumbInput[] = [];
    const seen: string[] = [];
    const provider = createMediaHealthProvider(
      source,
      (c) => sink.push(c),
      undefined,
      () => 0,
      (url) => {
        seen.push(url);
        if (url.includes('secret-host')) return undefined;
        return url.replace('cdn', 'edge');
      },
    );
    provider.start({} as OptionsContainer);
    doc.emit(
      'error',
      ev(
        video({
          currentSrc: 'https://secret-host.example/a.mp4',
          error: { code: 3, message: 'Fail secret-host.example' },
        }).el,
      ),
    );
    doc.emit(
      'error',
      ev(
        video({ currentSrc: 'https://cdn.example/a.mp4', error: { code: 3, message: 'Fail' } }).el,
      ),
    );
    doc.emit('waiting', ev(video({ currentSrc: 'blob:https://a.example/id' }).el));
    doc.emit('waiting', ev(video({ currentSrc: '', src: '' }).el)); // no address: nothing to filter
    doc.emit(
      'error',
      ev(
        video({
          currentSrc: 'https://plain.example/a.mp4',
          error: { code: 3, message: 'Fail plain' },
        }).el,
      ),
    );
    expect(sink[4]?.data).toMatchObject({
      src: expect.stringContaining('plain.example'),
      errorMessage: 'Fail plain',
    });
    const [hidden, rewritten, blob, none] = sink.map((c) => c.data as Record<string, unknown>);
    expect(hidden).not.toHaveProperty('src');
    expect(hidden).not.toHaveProperty('errorMessage');
    expect(hidden).toMatchObject({ code: 3, 'view.tag': 'video' });
    expect(rewritten).toMatchObject({ src: expect.stringContaining('edge.example') });
    expect(rewritten).not.toHaveProperty('errorMessage'); // the text may quote the original address
    expect(blob?.src).toBe('blob:');
    expect(none).not.toHaveProperty('src');
    expect(seen).toEqual([
      'https://secret-host.example/a.mp4',
      'https://cdn.example/a.mp4',
      'blob:',
      'https://plain.example/a.mp4',
    ]);
  });

  it('shows the address filter only what will be recorded, not what the cap drops', () => {
    const doc = fakeDoc();
    const source = createMediaHealthSource({ document: doc, scheduler: fakeScheduler() });
    const seen: string[] = [];
    const provider = createMediaHealthProvider(
      source,
      () => {},
      undefined,
      () => 0,
      (url) => {
        seen.push(url);
        return url;
      },
    );
    provider.start({} as OptionsContainer);
    for (let i = 0; i < 25; i++) doc.emit('waiting', ev(video().el));
    expect(seen).toHaveLength(20);
  });

  it('drops the error text when the address cannot be vetted (none, or too long to report)', () => {
    const doc = fakeDoc();
    const source = createMediaHealthSource({ document: doc, scheduler: fakeScheduler() });
    const sink: BreadcrumbInput[] = [];
    const filter = vi.fn((url: string) => url);
    createMediaHealthProvider(
      source,
      (c) => sink.push(c),
      undefined,
      () => 0,
      filter,
    ).start({} as OptionsContainer);
    doc.emit(
      'error',
      ev(
        video({
          currentSrc: `https://cdn.example/${'a'.repeat(9000)}`,
          error: { code: 3, message: 'quotes https://payroll.corp.internal/x' },
        }).el,
      ),
    );
    doc.emit(
      'error',
      ev(video({ currentSrc: '', src: '', error: { code: 3, message: 'no address' } }).el),
    );
    doc.emit('waiting', ev(video({ currentSrc: '', src: '' }).el)); // no message at all: unchanged
    expect(filter).not.toHaveBeenCalled();
    expect(sink).toHaveLength(3);
    for (const c of sink) expect(c.data).not.toHaveProperty('errorMessage');
  });

  it('keeps the rate window open for its full 10 s', () => {
    const { doc, sink, provider, setNow } = rig();
    provider.start({} as OptionsContainer);
    setNow(1);
    for (let i = 0; i < 20; i++) doc.emit('waiting', ev(video().el));
    setNow(9_999); // 9998 ms into the window: still full
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(20);
  });

  it('tells the source to re-baseline on every blackout transition, until stopped', () => {
    const listeners = new Set<(on: boolean) => void>();
    const gate: BlackoutGate = {
      isActive: () => false,
      onChange: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    const doc = fakeDoc();
    const source = createMediaHealthSource({ document: doc, scheduler: fakeScheduler() });
    const rebaseline = vi.fn();
    (source as unknown as { rebaseline: () => void }).rebaseline = rebaseline;
    const provider = createMediaHealthProvider(source, () => {}, gate);
    provider.start({} as OptionsContainer);
    for (const l of listeners) l(true);
    for (const l of listeners) l(false);
    expect(rebaseline).toHaveBeenCalledTimes(2);
    provider.stop();
    expect(listeners.size).toBe(0);
  });

  it('forgets suppressed counts across a restart', () => {
    const { doc, sink, provider } = rig();
    provider.start({} as OptionsContainer);
    for (let i = 0; i < 25; i++) doc.emit('waiting', ev(video().el));
    provider.stop();
    provider.start({} as OptionsContainer);
    doc.emit('waiting', ev(video().el));
    expect(sink).toHaveLength(21);
    expect(sink[20]?.data).not.toHaveProperty('suppressed');
  });
});

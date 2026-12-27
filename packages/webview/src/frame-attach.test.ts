import { describe, expect, it, vi } from 'vitest';
import { createFrameAttachments, MAX_ATTACHED_FRAMES } from './frame-attach';

interface Doc {
  documentElement: object | null;
}
const doc = (): Doc => ({ documentElement: {} });
const frame = (win: object | null, contentDocument: unknown) => ({
  contentWindow: win,
  contentDocument,
});

const make = (
  scripted: (win: unknown, doc: unknown) => boolean = () => false,
  stale?: (win: unknown) => void,
) => {
  const started: Array<{ win: unknown; doc: unknown; stop: ReturnType<typeof vi.fn> }> = [];
  const attachments = createFrameAttachments({
    hasScript: scripted,
    ...(stale !== undefined ? { stale } : {}),
    start(win, d) {
      const stop = vi.fn();
      started.push({ win, doc: d, stop });
      return { stop };
    },
  });
  const attached = (win: object): boolean =>
    started.some((s) => s.win === win && attachments.isCurrent(win, s.doc));
  return { attached, attachments, started };
};

describe('createFrameAttachments (a same-origin frame no script bubbled for)', () => {
  it('attaches to a readable same-origin frame document, once, however often it is synced', () => {
    const { attached, attachments, started } = make();
    const win = {};
    const d = doc();
    attachments.sync([frame(win, d)]);
    attachments.sync([frame(win, d)]);
    expect(started).toHaveLength(1);
    expect(started[0]?.win).toBe(win);
    expect(started[0]?.doc).toBe(d);
    expect(attached(win)).toBe(true);
  });

  it('skips a frame with no readable document (cross-origin answers null), or no window yet', () => {
    const { attachments, started } = make();
    attachments.sync([frame({}, null), frame({}, undefined), frame(null, doc())]);
    expect(started).toHaveLength(0);
  });

  it('skips a frame whose own script already bubbled', () => {
    const win = {};
    const { attachments, started } = make((w) => w === win);
    attachments.sync([frame(win, doc())]);
    expect(started).toHaveLength(0);
  });

  it('skips a frame whose document cannot be read (a throwing getter)', () => {
    const { attachments, started } = make();
    const el = {
      contentWindow: {},
      get contentDocument(): unknown {
        throw new Error('denied');
      },
    };
    expect(() => attachments.sync([el])).not.toThrow();
    expect(started).toHaveLength(0);
  });

  it('re-attaches when the frame holds a NEW document (a navigation)', () => {
    const { attachments, started } = make();
    const win = {};
    attachments.sync([frame(win, doc())]);
    attachments.sync([frame(win, doc())]);
    expect(started).toHaveLength(2);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('re-attaches after document.open: the same document with a new root element', () => {
    const { attachments, started } = make();
    const win = {};
    const d = doc();
    attachments.sync([frame(win, d)]);
    d.documentElement = {};
    attachments.sync([frame(win, d)]);
    expect(started).toHaveLength(2);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the attachment of a frame that is gone', () => {
    const { attached, attachments, started } = make();
    const win = {};
    attachments.sync([frame(win, doc())]);
    attachments.sync([]);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
    expect(attached(win)).toBe(false);
  });

  it('stops the attachment of a frame that turned cross-origin (no readable document)', () => {
    const { attachments, started } = make();
    const win = {};
    attachments.sync([frame(win, doc())]);
    attachments.sync([frame(win, null)]);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it('release: a live script of its own bubbled, so ours stops and is not started again', () => {
    const win = {};
    let scripted = false;
    const { attached, attachments, started } = make(() => scripted);
    const d = doc();
    attachments.sync([frame(win, d)]);
    scripted = true;
    attachments.release(win);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
    expect(attached(win)).toBe(false);
    attachments.sync([frame(win, d)]);
    expect(started).toHaveLength(1);
  });

  it('release stops an attachment on ANY document of the window: a live script is on the current one, so ours is for an older one', () => {
    const { attached, attachments, started } = make();
    const win = {};
    attachments.sync([frame(win, doc())]);
    attachments.release(win);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
    expect(attached(win)).toBe(false);
  });

  it('a window whose script bubbled from an OLD document is attached to when it holds a new one', () => {
    const win = {};
    const oldDoc = doc();
    const { attachments, started } = make((w, d) => w === win && d === oldDoc);
    attachments.sync([frame(win, oldDoc)]);
    expect(started).toHaveLength(0);
    attachments.sync([frame(win, doc())]);
    expect(started).toHaveLength(1);
  });

  it('release of a window that is not ours does nothing', () => {
    const { attachments } = make();
    expect(() => attachments.release({})).not.toThrow();
  });

  it('is bounded: frames past the cap are not attached, and sync reports it (the caller masks whole)', () => {
    const { attachments, started } = make();
    const frames = Array.from({ length: MAX_ATTACHED_FRAMES + 3 }, () => frame({}, doc()));
    expect(attachments.sync(frames)).toBe(true);
    expect(started).toHaveLength(MAX_ATTACHED_FRAMES);
    expect(attachments.sync(frames.slice(0, MAX_ATTACHED_FRAMES))).toBe(false);
  });

  it('a frame swapped for another in one batch at the cap is attached: the leaving one does not count against the cap', () => {
    const { attachments, started } = make();
    const frames = Array.from({ length: MAX_ATTACHED_FRAMES }, () => frame({}, doc()));
    expect(attachments.sync(frames)).toBe(false);
    const swapped = [...frames.slice(1), frame({}, doc())];
    expect(attachments.sync(swapped)).toBe(false); // not reported as unattached
    expect(started).toHaveLength(MAX_ATTACHED_FRAMES + 1);
  });

  it('a start that returns nothing (it failed) leaves the frame unattached and is retried at the next sync', () => {
    let ok = false;
    const stop = vi.fn();
    const attachments = createFrameAttachments({
      hasScript: () => false,
      start: () => (ok ? { stop } : undefined),
    });
    const win = {};
    const d = doc();
    expect(attachments.sync([frame(win, d)])).toBe(true); // an unattached frame counts as unmasked: the caller fails closed
    ok = true;
    expect(attachments.sync([frame(win, d)])).toBe(false);
    expect(attachments.isCurrent(win, d)).toBe(true);
  });

  it('stopAll stops every attachment', () => {
    const { attachments, started } = make();
    attachments.sync([frame({}, doc()), frame({}, doc())]);
    attachments.stopAll();
    expect(started.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
    attachments.sync([]);
    expect(started.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
  });

  it('a stop that throws costs only itself', () => {
    const attachments = createFrameAttachments({
      hasScript: () => false,
      start: () => ({
        stop() {
          throw new Error('stop');
        },
      }),
    });
    attachments.sync([frame({}, doc())]);
    expect(() => attachments.stopAll()).not.toThrow();
  });

  it('after a re-attach (a new document) a script on that document means no attachment', () => {
    const win = {};
    const oldDoc = doc();
    const newDoc = doc();
    let scripted = false;
    const { attached, attachments, started } = make(
      (w, d) => scripted && w === win && d === newDoc,
    );
    attachments.sync([frame(win, oldDoc)]);
    expect(started).toHaveLength(1);
    scripted = true;
    attachments.sync([frame(win, newDoc)]);
    expect(started).toHaveLength(1);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
    expect(attached(win)).toBe(false);
  });

  it('isCurrent: true only for the document the attachment holds; another document, an unreadable one (undefined) and a window of nobody answer false', () => {
    const { attachments } = make();
    const win = {};
    const d = doc();
    attachments.sync([frame(win, d)]);
    expect(attachments.isCurrent(win, d)).toBe(true);
    expect(attachments.isCurrent(win, doc())).toBe(false);
    expect(attachments.isCurrent(win, undefined)).toBe(false);
    expect(attachments.isCurrent({}, d)).toBe(false);
    expect(attachments.isCurrent({}, undefined)).toBe(false); // nobody's window with an unreadable document is not ours
  });

  it('stale: told when an attached frame is still there but its document turned unreadable, never when the frame is gone or the document only changed', () => {
    const stale = vi.fn();
    const { attachments, started } = make(() => false, stale);
    const win = {};
    attachments.sync([frame(win, doc())]);
    attachments.sync([frame(win, null)]); // turned cross-origin
    expect(stale).toHaveBeenCalledTimes(1);
    expect(stale).toHaveBeenCalledWith(win);
    expect(started[0]?.stop).toHaveBeenCalledTimes(1);
    const other = {};
    attachments.sync([frame(other, doc())]);
    attachments.sync([]); // the frame is gone
    expect(stale).toHaveBeenCalledTimes(1);
    const third = {};
    attachments.sync([frame(third, doc())]);
    attachments.sync([frame(third, doc())]); // a new document: re-attached, not stale
    expect(stale).toHaveBeenCalledTimes(1);
  });
});

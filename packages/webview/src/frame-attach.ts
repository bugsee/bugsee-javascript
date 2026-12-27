import { ArrayFrom } from '@bugsee/util';
import { frameDocument, frameWindow, MapCtor, SetCtor } from './dom-reads';

// Same-origin child frames that no script of ours bubbled for (#856).
//
// A frame's secure rects reach its parent only from a script RUNNING in that frame (obscuring-composer.ts). Native injects the script
// at document start, but not into every document: a script-created `about:blank` iframe filled through `document.open/write` never
// receives it (Android measured this), and a `srcdoc` frame may not either. Such a child went unmasked (fail OPEN). A same-origin
// child's document is READABLE from here, so the parent runs the same obscuring on it itself; a child that has a script of its own
// bubbles as before and the attachment steps aside. A cross-origin child without a script is unreadable: that stays native's job
// (native injects into all frames).

/** The most frames attached at once; past it the caller masks its own frame whole (an unattached frame is an unmasked one). */
export const MAX_ATTACHED_FRAMES = 64;

/** What an attachment needs of a frame element. */
export interface AttachableFrame {
  readonly contentWindow?: unknown;
  /** The framed document: null for a cross-origin frame (and for an `<object>` holding none). A getter that throws reads as null. */
  readonly contentDocument?: unknown;
}

export interface FrameAttachment {
  stop(): void;
}

interface Entry {
  readonly attachment: FrameAttachment;
  readonly doc: unknown;
  /** The document's root element when attached: `document.open()` keeps the document but replaces this, and drops its listeners. */
  readonly root: unknown;
}

export interface FrameAttachments {
  /**
   * Reconcile the attachments with the frame elements now present: attach a readable child document that no script bubbled for,
   * re-attach one whose document was replaced or re-opened, detach what is gone or became unreadable. Returns true when a
   * readable frame is left UNATTACHED (over the cap, or the attach failed): the caller masks its own frame whole.
   */
  sync(frames: readonly AttachableFrame[]): boolean;
  /** A report from this window was accepted: a LIVE script of its current document, or a report while the window shows another (or an unreadable) document than ours. Any attachment on it steps aside (its late feed must never overwrite that report). */
  release(win: unknown): void;
  /** Does the attachment on this window belong to THIS document? False for another document, and for an unreadable one (`undefined`): that attachment is stale. */
  isCurrent(win: unknown, doc: unknown): boolean;
  stopAll(): void;
}

const readDocument = (frame: AttachableFrame): { doc: unknown; root: unknown } | undefined => {
  try {
    const doc = frameDocument(frame);
    if (doc == null) {
      return undefined;
    }
    return { doc, root: (doc as { documentElement?: unknown }).documentElement };
  } catch {
    return undefined; // an unreadable document (cross-origin, or a hostile getter): native's job
  }
};

export function createFrameAttachments(opts: {
  /** Did a script running in this child window's CURRENT document bubble (so there is nothing for us to do)? A window outlives its documents. */
  hasScript(win: unknown, doc: unknown): boolean;
  /** Run the obscuring on the child document; undefined when it cannot start. */
  start(win: unknown, doc: unknown): FrameAttachment | undefined;
  /** An attachment was stopped because its frame is still there but its document turned UNREADABLE (a cross-origin one committed): the frame is masked whole until that document reports. */
  stale?(win: unknown): void;
}): FrameAttachments {
  const entries = new MapCtor<unknown, Entry>();

  const stopEntry = (win: unknown): void => {
    const entry = entries.get(win);
    entries.delete(win);
    try {
      entry?.attachment.stop();
    } catch {
      // a child that cannot stop costs only itself
    }
  };

  return {
    sync(frames) {
      const seen = new SetCtor<unknown>();
      const present = new SetCtor<unknown>();
      const live: Array<{ win: unknown; read: { doc: unknown; root: unknown } }> = [];
      for (let f = 0; f < frames.length; f += 1) {
        const frame = frames[f] as AttachableFrame;
        const win = frameWindow(frame);
        const read = win == null ? undefined : readDocument(frame);
        if (win != null) {
          present.add(win);
        }
        if (win == null || read === undefined) {
          continue;
        }
        seen.add(win);
        live[live.length] = { win, read };
      }
      // the attachments of frames that are gone (or turned unreadable) go FIRST: a frame swapped for another in one batch at the cap must not
      // count the leaving one against it
      for (const win of ArrayFromKeys(entries)) {
        if (!seen.has(win)) {
          stopEntry(win);
          if (present.has(win)) {
            opts.stale?.(win); // the window is still a frame's, its document is not ours to read any more
          }
        }
      }
      let unattached = false;
      for (let i = 0; i < live.length; i += 1) {
        const { win, read } = live[i] as (typeof live)[number];
        const entry = entries.get(win);
        if (entry !== undefined) {
          if (entry.doc === read.doc && entry.root === read.root) {
            continue;
          }
          stopEntry(win); // a new document, or the same one re-opened: its listeners are gone
        }
        if (opts.hasScript(win, read.doc)) {
          continue; // (also after a re-attach: the new document may carry a script of its own)
        }
        if (entries.size >= MAX_ATTACHED_FRAMES) {
          unattached = true;
          continue;
        }
        const attachment = opts.start(win, read.doc);
        if (attachment === undefined) {
          unattached = true;
          continue;
        }
        entries.set(win, { attachment, doc: read.doc, root: read.root });
      }
      return unattached;
    },
    release(win) {
      if (entries.has(win)) {
        stopEntry(win);
      }
    },
    isCurrent: (win, doc) => {
      const entry = entries.get(win);
      return entry !== undefined && entry.doc === doc;
    },
    stopAll() {
      for (const win of ArrayFromKeys(entries)) {
        stopEntry(win);
      }
    },
  };
}

function ArrayFromKeys(map: Map<unknown, unknown>): unknown[] {
  return ArrayFrom(map.keys());
}

import { neverThrow } from '@bugsee/core';
import { NumberIsFinite, ReflectApply } from '@bugsee/util';
import type { FrameSink } from './frame-sink';
import { encodeFrameList, encodeFrameRow, type FrameMessage } from './protocol';

// Several rows of a sub-frame in one message (#915), when native asked for it (`capture.frameBatchMs`). A row waits at most the window.
// Nothing is held that could not be sent: while the sink is not attached (its own ring keeps rows one by one, each aged by its own
// time), while the document is hidden or gone (timers slow down or stop), or without a `setTimeout`, a row goes at once as a plain
// `frame` (one that fails when called is found out by the first row listed, which leaves as a list of one). What is held is lost with the renderer. The frame has no channel from native, so a native report does not flush it.

export const FRAME_LIST_MAX_ROWS = 64;
export const FRAME_LIST_MAX_UNITS = 200_000;

/** One captured row, ready both ways: its envelope, and its plain `frame` message. */
export type ListRow = readonly [message: FrameMessage, text: string];

export interface FrameList {
  /**
   * `ends`: a row ends a request (`complete`, `error`, `abort`, `close`). `urgent`: it may open a report (an error, an HTTP error
   * status), so do not wait. `second`: the other row of a resource pair; the two are never split.
   */
  add(ends: boolean, urgent: boolean, first: ListRow, second?: ListRow): void;
  /** Send what is held and stop holding. */
  stop(): void;
}

type Listen = (type: string, listener: () => void, capture: boolean) => void;
type Timer = (fn: () => void, ms: number) => unknown;

export function createFrameList(
  global: unknown,
  windowMs: number,
  sink: FrameSink,
  frameId: string,
  timeOrigin: number,
  now: () => number,
  onError?: (error: unknown) => void,
): FrameList {
  const realm = global as {
    document?: { visibilityState?: unknown };
    setTimeout?: unknown;
    addEventListener?: Listen;
  };
  // Taken NOW (document start, before page scripts): what the page puts there later is not called.
  // What is not a function fails in `arm` like a throwing one.
  let timer = neverThrow(() => realm.setTimeout, onError) as Timer | false | undefined;
  // The held elements, comma separated: a string is nothing the page can reach (#859).
  let held = '';
  let count = 0;
  let ends = false;
  let since = 0;
  let last = 0; // the newest held row's `mono`
  let list = 0;
  let away = false;

  const flush = (): void => {
    if (!count) return;
    // The page owns the clock: one it broke after the rows were listed must neither throw from a timer nor strand them.
    const at = neverThrow(now) as number;
    const text = encodeFrameList(frameId, timeOrigin, NumberIsFinite(at) ? at : last, ends, held);
    held = '';
    count = 0;
    ends = false;
    list += 1;
    sink.post(text);
  };
  const hidden = (): unknown => neverThrow(() => realm.document?.visibilityState === 'hidden');
  const arm = (): void => {
    const mine = list;
    neverThrow(
      // the timer of a list already sent must not cut the next one short
      () => ReflectApply(timer as Timer, realm, [() => mine === list && flush(), windowMs]),
      (error) => {
        timer = false; // no more holding: one report
        onError?.(error);
        flush();
      },
    );
  };
  // Never removed: after `stop` there is nothing to send. A global with no page events still has the window.
  const on = (type: string, listener: () => void): void =>
    neverThrow(() => realm.addEventListener?.(type, listener, true));
  on('pagehide', () => {
    away = true;
    flush();
  });
  on('pageshow', () => {
    away = false;
  });
  on('visibilitychange', () => hidden() && flush());

  return {
    add(rowEnds, urgent, first, second) {
      let rows = encodeFrameRow(first[0]);
      if (second) rows += `,${encodeFrameRow(second[0])}`;
      const more = second ? 2 : 1;
      // A timer the page swallowed: an overdue list leaves with the next row, and so does one whose age the clock cannot tell. The page owns
      // that clock: it may cost a time stamp, never a row.
      const young = (): boolean => {
        const age = now() - since;
        return age >= 0 && age < windowMs;
      };
      if (count > 0 && !neverThrow(young)) flush();
      if (!timer || away || rows.length > FRAME_LIST_MAX_UNITS || !sink.attached() || hidden()) {
        flush();
        sink.post(first[1]);
        if (second) sink.post(second[1]);
        return;
      }
      // the comma that would join them counts too
      if (count + more > FRAME_LIST_MAX_ROWS || held.length + rows.length >= FRAME_LIST_MAX_UNITS)
        flush();
      const opens = count === 0;
      held += opens ? rows : `,${rows}`;
      count += more;
      ends ||= rowEnds;
      const { mono } = (second ?? first)[0];
      if (NumberIsFinite(mono)) last = mono;
      if (urgent) {
        flush();
      } else if (opens) {
        since = neverThrow(now) as number;
        arm();
      }
    },
    stop() {
      timer = false;
      flush();
    },
  };
}

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  type ControlSenderLike,
  createElectronMainControl,
  type IpcMainControlEventLike,
  type IpcMainControlListener,
} from './main-control';
import { BUGSEE_CONTROL_CHANNEL, BUGSEE_HELLO_CHANNEL } from './preload-bridge';
import { decodeControl, encodeControl, encodeHello } from './protocol';

function fakeIpcMain() {
  const listeners = new Map<string, Set<IpcMainControlListener>>();
  return {
    ipcMain: {
      on(channel: string, listener: IpcMainControlListener): void {
        const set = listeners.get(channel) ?? new Set<IpcMainControlListener>();
        listeners.set(channel, set);
        set.add(listener);
      },
      removeListener(channel: string, listener: IpcMainControlListener): void {
        listeners.get(channel)?.delete(listener);
      },
    },
    emit(channel: string, event: IpcMainControlEventLike, ...args: unknown[]): void {
      for (const l of listeners.get(channel) ?? []) {
        l(event, ...args);
      }
    },
    has(channel: string): boolean {
      return (listeners.get(channel)?.size ?? 0) > 0;
    },
  };
}

function fakeSender(id = 1) {
  const sent: Array<{ channel: string; raw: string }> = [];
  return {
    sender: { id, send: vi.fn((channel: string, raw: string) => sent.push({ channel, raw })) },
    sent,
  };
}

describe('createElectronMainControl', () => {
  it('start() registers a listener on the hello channel', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(false);
    control.start();
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(true);
  });

  it('replies to a hello with the session id on the control channel and registers the renderer', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 'sess-1' });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(control.rendererCount).toBe(1);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.channel).toBe(BUGSEE_CONTROL_CHANNEL);
    expect(decodeControl((r.sent[0] as { raw: string }).raw)).toEqual({
      command: 'session',
      sessionId: 'sess-1',
      blackout: false,
    });
  });

  it('broadcasts blackout start / end to every registered renderer', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = fakeSender(1);
    const b = fakeSender(2);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: a.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: b.sender }, encodeHello());
    control.blackoutStart();
    control.blackoutEnd();
    for (const r of [a, b]) {
      expect(r.sent.slice(1).map((m) => decodeControl(m.raw)?.command)).toEqual([
        'blackout-start',
        'blackout-end',
      ]);
    }
  });

  it('checkout() asks every live renderer for a fresh replay base, skipping destroyed and crashed ones', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const live = fakeSender(1);
    const gone = { ...fakeSender(2), destroyed: false };
    const goneSender = Object.assign(gone.sender, { isDestroyed: () => gone.destroyed });
    const crashed = fakeSender(3);
    const crashedSender = Object.assign(crashed.sender, { isCrashed: () => true });
    for (const sender of [live.sender, goneSender, crashedSender]) {
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender }, encodeHello());
    }
    gone.destroyed = true;
    control.checkout();
    expect(live.sent.slice(1).map((m) => decodeControl(m.raw)?.command)).toEqual(['checkout']);
    expect(gone.sent.slice(1)).toEqual([]);
    expect(crashed.sent.slice(1)).toEqual([]);
    expect(control.rendererCount).toBe(2); // the destroyed one was pruned on the way past
  });

  it('the hello reply carries the CURRENT blackout state, so a renderer born mid-blackout stays dark', () => {
    const ipc = fakeIpcMain();
    let blackout = true;
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      isBlackout: () => blackout,
    });
    control.start();
    const during = fakeSender(1);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: during.sender }, encodeHello());
    expect(decodeControl((during.sent[0] as { raw: string }).raw)).toEqual({
      command: 'session',
      sessionId: 's1',
      blackout: true,
    });
    blackout = false;
    const after = fakeSender(2);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: after.sender }, encodeHello());
    expect(decodeControl((after.sent[0] as { raw: string }).raw)?.blackout).toBe(false);
  });

  it('a throwing isBlackout fails CLOSED (the renderer is told blackout is on)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      isBlackout: () => {
        throw new Error('gate gone');
      },
    });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(decodeControl((r.sent[0] as { raw: string }).raw)?.blackout).toBe(true);
  });

  it('without an isBlackout probe the reply still states bo:false explicitly', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    const raw = (r.sent[0] as { raw: string }).raw;
    expect(JSON.parse(raw).bo).toBe(false);
    expect(decodeControl(raw)?.blackout).toBe(false);
  });

  it('ignores a non-hello message on the hello channel (no reply, no registration)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeControl({ command: 'pause' }));
    expect(control.rendererCount).toBe(0);
    expect(r.sender.send).not.toHaveBeenCalled();
  });

  it('ignores a non-string arg on the hello channel', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, { not: 'a string' });
    expect(control.rendererCount).toBe(0);
    expect(r.sender.send).not.toHaveBeenCalled();
  });

  it('does not register a hello whose event has no sender', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    ipc.emit(BUGSEE_HELLO_CHANNEL, {}, encodeHello());
    expect(control.rendererCount).toBe(0);
  });

  it('broadcasts pause/resume/flush to every registered renderer', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = fakeSender(1);
    const b = fakeSender(2);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: a.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: b.sender }, encodeHello());
    a.sent.length = 0; // drop the session replies
    b.sent.length = 0;

    control.pause();
    control.resume();
    control.flush();

    for (const s of [a, b]) {
      expect(s.sent.map((m) => decodeControl(m.raw)?.command)).toEqual([
        'pause',
        'resume',
        'flush',
      ]);
      expect(s.sent.every((m) => m.channel === BUGSEE_CONTROL_CHANNEL)).toBe(true);
    }
  });

  it('stop() broadcasts stop to every renderer AND removes the hello listener', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = fakeSender(1);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: a.sender }, encodeHello());
    a.sent.length = 0;

    control.stop();

    expect(a.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['stop']);
    expect(ipc.has(BUGSEE_HELLO_CHANNEL)).toBe(false); // listener removed
  });

  it('declares the trace names the host owns in every session reply (`ho`), including a reload’s repeat hello', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      hostOwnedTraces: ['displays', 'ram_js_heap_total'],
    });
    control.start();
    const r = fakeSender(7);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(r.sent.map((m) => decodeControl(m.raw)?.hostOwnedTraces)).toEqual([
      ['displays', 'ram_js_heap_total'],
      ['displays', 'ram_js_heap_total'],
    ]);
  });

  it('a reply carries a COPY of the declared names (a later mutation of the option array changes nothing)', () => {
    const ipc = fakeIpcMain();
    const owned = ['displays'];
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      hostOwnedTraces: owned,
    });
    control.start();
    owned.push('battery');
    const r = fakeSender(7);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(decodeControl(r.sent[0]?.raw as string)?.hostOwnedTraces).toEqual(['displays']);
  });

  it('states no `ho` at all without an option (the renderer keeps its built-in default)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const r = fakeSender(7);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(JSON.parse(r.sent[0]?.raw as string)).not.toHaveProperty('ho');
  });

  describe('key window (C26)', () => {
    /** The windows: webContents id -> owning window id; `key` is the key window's id. */
    function world(
      owners: Record<number, number | undefined>,
      key: { id: number | undefined | null },
    ) {
      const ipc = fakeIpcMain();
      const onError = vi.fn();
      const control = createElectronMainControl({
        ipcMain: ipc.ipcMain,
        sessionId: 's1',
        onError,
        keyWindow: {
          currentId: () => key.id,
          ownerId: (sender) => owners[sender.id as number],
        },
      });
      control.start();
      const join = (id: number) => {
        const r = fakeSender(id);
        ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
        return r;
      };
      return { control, join, onError };
    }
    const decoded = (r: ReturnType<typeof fakeSender>) => r.sent.map((m) => decodeControl(m.raw));

    it("each session reply states whether THAT renderer's window is the key window", () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: 1, 12: 2 }, key);
      expect(decoded(w.join(11))[0]?.keyWindow).toBe(true);
      expect(decoded(w.join(12))[0]?.keyWindow).toBe(false);
    });

    it('a renderer whose owning window CANNOT be resolved fails OPEN (key): an unresolvable window is never silenced; with no key window an owned one is not key', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: undefined }, key);
      expect(decoded(w.join(11))[0]?.keyWindow).toBe(true);
      key.id = undefined;
      const w2 = world({ 11: 1 }, key);
      expect(decoded(w2.join(11))[0]?.keyWindow).toBe(false);
    });

    it('keyWindowChanged() tells ONLY the renderers whose state changed (window-key true/false), and nothing when nothing changed', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: 1, 12: 2, 13: 3 }, key);
      const a = w.join(11);
      const b = w.join(12);
      const c = w.join(13);
      for (const r of [a, b, c]) r.sent.length = 0;
      w.control.keyWindowChanged(); // same key: nothing to say
      expect([a, b, c].map((r) => r.sent.length)).toEqual([0, 0, 0]);
      key.id = 2;
      w.control.keyWindowChanged();
      expect(decoded(a)).toEqual([{ command: 'window-key', keyWindow: false }]);
      expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]);
      expect(c.sent).toEqual([]); // window 3 was not key and still is not
      key.id = undefined; // the last window closed
      w.control.keyWindowChanged();
      expect(decoded(b).at(-1)).toEqual({ command: 'window-key', keyWindow: false });
      expect(a.sent).toHaveLength(1);
    });

    it('a key window the probe CANNOT SAY (null: the window list failed) fails OPEN, whereas "no key window" (undefined) does not', () => {
      const key = { id: null as number | undefined | null };
      const w = world({ 11: 1 }, key);
      const r = w.join(11);
      expect(decoded(r)[0]?.keyWindow).toBe(true); // cannot say: never silenced
      key.id = undefined;
      w.control.keyWindowChanged();
      expect(decoded(r).at(-1)).toEqual({ command: 'window-key', keyWindow: false }); // genuinely none
      key.id = null;
      w.control.keyWindowChanged();
      expect(decoded(r).at(-1)).toEqual({ command: 'window-key', keyWindow: true }); // recovers once it cannot say
    });

    it('an ownerless renderer stays key through every change (it can never be silenced, whichever window is key)', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: undefined }, key);
      const r = w.join(11);
      r.sent.length = 0;
      key.id = 2;
      w.control.keyWindowChanged();
      key.id = undefined;
      w.control.keyWindowChanged();
      expect(r.sent).toEqual([]);
    });

    it('a CRASHED renderer is not addressed (no frame) and keeps its old state, so the change reaches it once it can hear it', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: 1, 12: 2 }, key);
      const r = w.join(11);
      w.join(12);
      let crashed = true;
      (r.sender as { isCrashed?: () => boolean }).isCrashed = () => crashed;
      r.sent.length = 0;
      key.id = 2;
      w.control.keyWindowChanged();
      expect(r.sent).toEqual([]);
      crashed = false;
      w.control.keyWindowChanged();
      expect(decoded(r)).toEqual([{ command: 'window-key', keyWindow: false }]);
    });

    it('a repeat hello (reload) re-states the CURRENT key flag, and a later change is still diffed against it', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: 1, 12: 2 }, key);
      const r = w.join(11);
      w.join(12);
      key.id = 2;
      w.control.keyWindowChanged(); // 11 loses the key
      const reload = w.join(11);
      expect(decoded(reload)[0]?.keyWindow).toBe(false);
      r.sent.length = 0;
      key.id = 1;
      w.control.keyWindowChanged();
      expect(decoded(r)).toEqual([{ command: 'window-key', keyWindow: true }]);
    });

    describe('a key window that runs no SDK renderer (a focused window with no Bugsee in it)', () => {
      it('keeps the LAST window that did: its renderer stays key, the others stay non-key (never all silenced)', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        const a = w.join(11);
        const b = w.join(12);
        a.sent.length = 0;
        b.sent.length = 0;
        key.id = 9; // the user focuses a window with no SDK
        w.control.keyWindowChanged();
        expect([a.sent, b.sent]).toEqual([[], []]); // window 1 is still the participating key window
        key.id = 2;
        w.control.keyWindowChanged();
        expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]);
        key.id = 9;
        w.control.keyWindowChanged();
        expect(b.sent).toHaveLength(1); // window 2 is now the last participating one
      });

      it('a window that takes focus BEFORE its renderer says hello: when the hello arrives the previously key renderer is re-evaluated and told window-key false', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        const a = w.join(11);
        key.id = 2; // window 2 takes focus at creation; its page has not loaded the SDK yet
        w.control.keyWindowChanged();
        expect(a.sent).toHaveLength(1); // only the session reply: window 1 is still the participating key window
        const b = w.join(12); // the SDK starts
        expect(decoded(b)[0]?.keyWindow).toBe(true);
        expect(decoded(a).at(-1)).toEqual({ command: 'window-key', keyWindow: false });
      });

      it('when the participating key renderer is GONE (render-process-gone) the others are re-evaluated at once, not at the next focus change', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        w.join(11);
        const b = w.join(12);
        key.id = 9; // a window with no SDK holds focus; window 1 stays the participating key
        w.control.keyWindowChanged();
        expect(decoded(b)).toHaveLength(1);
        w.control.rendererGone(11); // window 1's renderer dies; nothing else moves
        expect(decoded(b).at(-1)).toEqual({ command: 'window-key', keyWindow: true });
      });

      it("the same when a renderer's webContents is destroyed", () => {
        const key = { id: 1 as number | undefined | null };
        const ipc = fakeIpcMain();
        const control = createElectronMainControl({
          ipcMain: ipc.ipcMain,
          sessionId: 's1',
          keyWindow: {
            currentId: () => key.id,
            ownerId: (s) => ({ 11: 1, 12: 2 })[s.id as 11 | 12],
          },
        });
        control.start();
        const destroyed: Array<() => void> = [];
        const mk = (id: number) => {
          const r = fakeSender(id);
          (r.sender as { once?: (e: string, l: () => void) => void }).once = (_e, l) =>
            destroyed.push(l);
          ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
          return r;
        };
        mk(11);
        const b = mk(12);
        key.id = 9;
        control.keyWindowChanged();
        (b.sender as { isDestroyed?: () => boolean }).isDestroyed = () => false;
        destroyed[0]?.(); // window 1's webContents is destroyed
        expect(decoded(b).at(-1)).toEqual({ command: 'window-key', keyWindow: true });
      });

      it("the key window's renderer going away while its window is still the tracker's key (webContents `destroyed` BEFORE the window `closed`, or a crash) HOLDS the key: nobody is told key, nobody flashes in; the tracker's next key then wins", () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2, 13: 3 }, key);
        const a = w.join(11);
        const b = w.join(12);
        const c = w.join(13);
        for (const r of [a, b, c]) r.sent.length = 0;
        w.control.rendererGone(11); // window 1 is still the focused window, but its renderer is gone
        expect([a.sent, b.sent, c.sent]).toEqual([[], [], []]); // held: no all-key moment, no re-record anywhere
        key.id = 3; // the tracker's `closed` handling moves the key to ITS choice (window 3, not the earliest renderer, 2)
        w.control.keyWindowChanged();
        expect(decoded(c)).toEqual([{ command: 'window-key', keyWindow: true }]);
        expect(b.sent).toEqual([]);
      });

      it('the hold EXPIRES (a crash with no reload never gets a `closed`): the earliest remaining renderer then takes the key, and no timer survives stop()', () => {
        vi.useFakeTimers();
        try {
          const key = { id: 1 as number | undefined | null };
          const w = world({ 11: 1, 12: 2, 13: 3 }, key);
          w.join(11);
          const b = w.join(12);
          const c = w.join(13);
          b.sent.length = 0;
          c.sent.length = 0;
          w.control.rendererGone(11);
          vi.advanceTimersByTime(2999);
          expect(b.sent).toEqual([]);
          vi.advanceTimersByTime(2); // the hold is over: the timer re-evaluates by itself
          expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]);
          expect(c.sent).toEqual([]);
          const w2 = world({ 21: 1, 22: 2 }, { id: 1 });
          w2.join(21);
          w2.join(22);
          w2.control.rendererGone(21);
          expect(vi.getTimerCount()).toBeGreaterThan(0);
          w2.control.stop();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it('a new hold starts from ZERO: the clock of an earlier hold does not carry over after the window hosted a renderer again', () => {
        vi.useFakeTimers();
        try {
          const key = { id: 1 as number | undefined | null };
          const w = world({ 11: 1, 12: 2 }, key);
          w.join(11);
          const b = w.join(12);
          w.control.rendererGone(11);
          vi.advanceTimersByTime(2000);
          w.join(11); // the window reloads: it hosts a renderer again
          b.sent.length = 0;
          w.control.rendererGone(11); // and crashes again
          vi.advanceTimersByTime(2000); // 2 s into the NEW hold, 4 s after the first one started
          expect(b.sent).toEqual([]);
          vi.advanceTimersByTime(1100);
          expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]);
        } finally {
          vi.useRealTimers();
        }
      });

      it('a re-evaluation in the middle of a hold does not push its expiry later (the timer stays aimed at the hold start + 3 s)', () => {
        vi.useFakeTimers();
        try {
          const key = { id: 1 as number | undefined | null };
          const w = world({ 11: 1, 12: 2 }, key);
          w.join(11);
          const b = w.join(12);
          w.control.rendererGone(11);
          vi.advanceTimersByTime(1000);
          w.control.keyWindowChanged(); // nothing changed, still held
          b.sent.length = 0;
          vi.advanceTimersByTime(2100); // 3.1 s after the hold began
          expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]);
        } finally {
          vi.useRealTimers();
        }
      });

      it('crash then reload: while held nobody writes; the reloaded renderer (same window) is key again at once', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        w.join(11);
        const b = w.join(12);
        b.sent.length = 0;
        w.control.rendererGone(11);
        expect(b.sent).toEqual([]);
        const reloaded = w.join(11);
        expect(decoded(reloaded)[0]?.keyWindow).toBe(true);
        expect(b.sent).toEqual([]); // window 2 was never told key
      });

      it('an ownerless renderer is not a participating window: with the key on a window without an SDK the owned renderer is held, then (after the startup grace) the one that takes the key', () => {
        vi.useFakeTimers();
        try {
          const key = { id: 9 as number | undefined | null };
          const w = world({ 11: undefined, 12: 2 }, key);
          w.join(11);
          const b = w.join(12);
          expect(decoded(b)[0]?.keyWindow).toBe(false); // startup grace: the key window's SDK may still be loading
          vi.advanceTimersByTime(3100);
          expect(decoded(b).at(-1)).toEqual({ command: 'window-key', keyWindow: true });
        } finally {
          vi.useRealTimers();
        }
      });

      it('a destroyed renderer that has not been forgotten yet does not count as hosting the key window (the key is held, not handed to its window)', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        const a = w.join(11);
        (a.sender as { isDestroyed?: () => boolean }).isDestroyed = () => true;
        expect(decoded(w.join(12))[0]?.keyWindow).toBe(false); // held on window 1, whose renderer is dead
      });

      it("STARTUP: while the tracker's key window has not said hello yet the first renderer to arrive is held (no stray value from another window); when the key window's renderer joins it takes the key", () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 3 }, key);
        const third = w.join(12); // window 3\'s page loads first
        expect(decoded(third)[0]?.keyWindow).toBe(false);
        const first = w.join(11);
        expect(decoded(first)[0]?.keyWindow).toBe(true);
        expect(decoded(third).at(-1)?.keyWindow).toBe(false); // never told key: no stray write
        expect(third.sent).toHaveLength(1);
      });

      it('with no participating window and no key window ever hosting one, the renderer is key after the startup grace', () => {
        vi.useFakeTimers();
        try {
          const key = { id: 9 as number | undefined | null };
          const w = world({ 11: 1 }, key);
          const r = w.join(11);
          expect(decoded(r)[0]?.keyWindow).toBe(false);
          vi.advanceTimersByTime(3100);
          expect(decoded(r).at(-1)).toEqual({ command: 'window-key', keyWindow: true });
        } finally {
          vi.useRealTimers();
        }
      });

      it('forgets a last key window that no longer hosts a renderer (it closed) and falls back to fail-open', () => {
        const key = { id: 1 as number | undefined | null };
        const w = world({ 11: 1, 12: 2 }, key);
        const a = w.join(11);
        const b = w.join(12);
        (a.sender as { isDestroyed?: () => boolean }).isDestroyed = () => true; // window 1 is gone
        key.id = 9;
        b.sent.length = 0;
        w.control.keyWindowChanged();
        expect(decoded(b)).toEqual([{ command: 'window-key', keyWindow: true }]); // nobody left to prefer: open
      });
    });

    it('one re-evaluation costs a LINEAR number of probe calls (the key is computed once, not per renderer)', () => {
      const ipc = fakeIpcMain();
      let ownerCalls = 0;
      let currentCalls = 0;
      const key = { id: 1 as number | undefined | null };
      const N = 50;
      const control = createElectronMainControl({
        ipcMain: ipc.ipcMain,
        sessionId: 's1',
        keyWindow: {
          currentId: () => {
            currentCalls += 1;
            return key.id;
          },
          ownerId: (sender) => {
            ownerCalls += 1;
            return sender.id as number;
          },
        },
      });
      control.start();
      for (let id = 1; id <= N; id++) {
        ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: fakeSender(id).sender }, encodeHello());
      }
      ownerCalls = 0;
      currentCalls = 0;
      key.id = 25;
      control.keyWindowChanged();
      expect(ownerCalls).toBeLessThanOrEqual(N + 1); // one owner lookup per renderer
      expect(currentCalls).toBe(1);
    });

    it('a failing probe is reported and fails OPEN (the renderer keeps writing; an unknown key never silences a window)', () => {
      const ipc = fakeIpcMain();
      const onError = vi.fn();
      const control = createElectronMainControl({
        ipcMain: ipc.ipcMain,
        sessionId: 's1',
        onError,
        keyWindow: {
          currentId: () => {
            throw new Error('windows');
          },
          ownerId: () => 1,
        },
      });
      control.start();
      const r = fakeSender(11);
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
      expect(decoded(r)[0]?.keyWindow).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'windows' }));
      control.keyWindowChanged(); // still failing: reported, nothing sent (state unchanged)
      expect(r.sent).toHaveLength(1);
    });

    it('a failing ownerId probe fails open too', () => {
      const ipc = fakeIpcMain();
      const control = createElectronMainControl({
        ipcMain: ipc.ipcMain,
        sessionId: 's1',
        keyWindow: {
          currentId: () => 1,
          ownerId: () => {
            throw new Error('owner');
          },
        },
      });
      control.start();
      const r = fakeSender(11);
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
      expect(decoded(r)[0]?.keyWindow).toBe(true); // no onError wired: silently fail open
    });

    it('without a keyWindow option the reply states no `kw` and keyWindowChanged() is a no-op', () => {
      const ipc = fakeIpcMain();
      const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
      control.start();
      const r = fakeSender(11);
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
      expect(JSON.parse(r.sent[0]?.raw as string)).not.toHaveProperty('kw');
      control.keyWindowChanged();
      expect(r.sent).toHaveLength(1);
    });

    it('a destroyed or gone renderer is not told, and is forgotten (a rejoin is diffed fresh)', () => {
      const key = { id: 1 as number | undefined | null };
      const w = world({ 11: 1, 12: 2 }, key);
      const a = w.join(11);
      const b = w.join(12);
      (b.sender as { isDestroyed?: () => boolean }).isDestroyed = () => true;
      a.sent.length = 0;
      b.sent.length = 0;
      key.id = 2;
      w.control.keyWindowChanged();
      expect(b.sent).toEqual([]); // destroyed: pruned, not addressed
      expect(w.control.rendererCount).toBe(1);
      expect(a.sent).toEqual([]); // window 2 hosts no live renderer: window 1 stays the participating key window
      w.control.rendererGone(11);
      key.id = 1;
      w.control.keyWindowChanged();
      expect(a.sent).toEqual([]); // forgotten: not addressed again
    });
  });

  it('dedupes a repeat hello from the same renderer (reload) but re-sends the session id', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 'sess-1' });
    control.start();
    const r = fakeSender();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(control.rendererCount).toBe(1); // one window, not two
    expect(r.sent).toHaveLength(2); // both hellos got a session reply
  });

  it('a renderer whose send throws (destroyed) does not break the broadcast to others', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const dead = {
      sender: {
        id: 1,
        send: vi.fn(() => {
          throw new Error('Object has been destroyed');
        }),
      },
    };
    const alive = fakeSender(2);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: dead.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: alive.sender }, encodeHello());
    alive.sent.length = 0;

    expect(() => control.pause()).not.toThrow();
    expect(alive.sent.map((m) => decodeControl(m.raw)?.command)).toEqual(['pause']);
  });

  it('tolerates a registered sender that lacks a send fn (no throw on broadcast)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: { id: 1 } }, encodeHello());
    expect(control.rendererCount).toBe(1);
    expect(() => control.pause()).not.toThrow();
  });

  it('honours channel overrides', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      helloChannel: 'hi',
      controlChannel: 'ctl',
    });
    control.start();
    const r = fakeSender();
    ipc.emit('hi', { sender: r.sender }, encodeHello());
    expect(r.sent[0]?.channel).toBe('ctl');
  });
});

// The renderer registry must SHRINK.
//
// Every window that ever said hello was retained for the process lifetime, pinning destroyed `webContents`
// objects — and whatever they retain — in the main process. An app that opens and closes windows in a loop
// leaks monotonically; `rendererCount`, documented as the window count, is wrong after the first close; and
// every pause/resume/flush/stop iterates a growing set of corpses.
//
// The fix hangs off the same lifecycle signal `render-process-gone` already relies on: a renderer that is
// gone is no longer a renderer.
describe('the renderer registry shrinks', () => {
  /** A sender that can be destroyed, the way a real `webContents` is. */
  function destroyableSender(id: number) {
    const sent: Array<{ channel: string; raw: string }> = [];
    const listeners: Array<() => void> = [];
    let destroyed = false;
    return {
      sent,
      /** How many `destroyed` listeners were installed — one per reload would be a listener leak. */
      destroyedSubscriptions: () => listeners.length,
      destroy: () => {
        destroyed = true;
        for (const l of listeners.splice(0)) l();
      },
      sender: {
        id,
        send: vi.fn((channel: string, raw: string) => {
          if (destroyed) throw new Error('Object has been destroyed');
          sent.push({ channel, raw });
        }),
        once: (event: string, listener: () => void) => {
          if (event === 'destroyed') listeners.push(listener);
        },
        isDestroyed: () => destroyed,
      },
    };
  }

  const helloFrom = (ipc: ReturnType<typeof fakeIpcMain>, sender: ControlSenderLike): void => {
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender }, encodeHello());
  };

  it('drops a renderer from the count when its webContents is destroyed', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = destroyableSender(1);
    const b = destroyableSender(2);
    helloFrom(ipc, a.sender);
    helloFrom(ipc, b.sender);
    expect(control.rendererCount).toBe(2);
    a.destroy();
    expect(control.rendererCount).toBe(1); // …the documented window count is right again
  });

  it('stops broadcasting to a destroyed renderer', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = destroyableSender(1);
    const b = destroyableSender(2);
    helloFrom(ipc, a.sender);
    helloFrom(ipc, b.sender);
    a.sent.length = 0;
    b.sent.length = 0;
    a.destroy();
    control.pause();
    expect(a.sent).toEqual([]); // the corpse is not addressed…
    expect(b.sent).toHaveLength(1); // …and the live renderer still is
  });

  it('prunes a renderer that reports itself destroyed without emitting the event', () => {
    // Belt and braces: `isDestroyed()` is the state Electron exposes, and a missed event would otherwise
    // keep the corpse forever. Broadcasting is where we notice.
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = destroyableSender(1);
    helloFrom(ipc, a.sender);
    // Destroy WITHOUT firing the listener, as a missed/absent event would leave it.
    (a.sender as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    control.pause();
    expect(control.rendererCount).toBe(0);
  });

  it('registers a plain sender with no lifecycle surface at all — the canary', () => {
    // The Electron object is host-supplied; a test double, an older Electron, or a proxy may expose neither
    // `once` nor `isDestroyed`. Such a sender must still be registered and still receive broadcasts.
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const plain = fakeSender(9);
    helloFrom(ipc, plain.sender);
    expect(control.rendererCount).toBe(1);
    plain.sent.length = 0;
    control.pause();
    expect(plain.sent).toHaveLength(1);
  });

  it('does not stack `destroyed` listeners on a reload’s repeat hello', () => {
    // `rendererCount` alone does not test this: the registry is a Set, so it dedupes whatever we do. What
    // a repeat subscription actually costs is a listener per reload on the real webContents — Electron
    // warns past ten of them — so the subscription count is the assertion that has teeth.
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = destroyableSender(1);
    helloFrom(ipc, a.sender);
    helloFrom(ipc, a.sender);
    helloFrom(ipc, a.sender);
    expect(control.rendererCount).toBe(1);
    expect(a.destroyedSubscriptions()).toBe(1);
  });
});

// A killed renderer is NOT destroyed: `isDestroyed()` stays false while its frame is gone, and Electron prints
// 'Error sending from webContents: Render frame was disposed' for every `send` (real Electron 44.9.3 smoke).
describe('crashed renderers are not addressed', () => {
  function crashable(id: number) {
    let crashed = false;
    let destroyedListeners = 0;
    const sent: string[] = [];
    return {
      sent,
      setCrashed: (v: boolean) => (crashed = v),
      subscriptions: () => destroyedListeners,
      sender: {
        id,
        send: vi.fn((_c: string, raw: string) => {
          sent.push(raw);
        }),
        once: () => {
          destroyedListeners++;
        },
        isDestroyed: () => false,
        isCrashed: () => crashed,
      } as ControlSenderLike,
    };
  }
  const hello = (ipc: ReturnType<typeof fakeIpcMain>, s: ControlSenderLike) =>
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: s }, encodeHello());

  it('never sends to a sender whose isCrashed() is true, but still reaches the others', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const dead = crashable(1);
    const live = crashable(2);
    hello(ipc, dead.sender);
    hello(ipc, live.sender);
    dead.sent.length = 0;
    live.sent.length = 0;
    dead.setCrashed(true);
    control.pause();
    expect(dead.sender.send).toHaveBeenCalledTimes(1); // only the hello reply
    expect(dead.sent).toEqual([]);
    expect(live.sent).toHaveLength(1);
  });

  it('a throwing isCrashed() is treated as not crashed (send is still attempted)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = crashable(1);
    (a.sender as { isCrashed: () => boolean }).isCrashed = () => {
      throw new Error('boom');
    };
    hello(ipc, a.sender);
    a.sent.length = 0;
    control.flush();
    expect(a.sent).toHaveLength(1);
  });

  it('rendererGone(id) forgets the sender; a reload re-handshakes and rejoins without stacking destroyed listeners', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = crashable(7);
    hello(ipc, a.sender);
    expect(control.rendererCount).toBe(1);
    a.setCrashed(true);
    control.rendererGone(99); // unknown id: no-op
    expect(control.rendererCount).toBe(1);
    control.rendererGone(7);
    expect(control.rendererCount).toBe(0);
    // the webContents reloads: a new frame says hello again while isCrashed() is false
    a.setCrashed(false);
    a.sent.length = 0;
    hello(ipc, a.sender);
    expect(control.rendererCount).toBe(1);
    expect(a.sent).toHaveLength(1); // the session reply
    expect(a.sent[0]).toContain('session');
    expect(a.subscriptions()).toBe(1); // not 2
    control.pause();
    expect(a.sent).toHaveLength(2);
  });

  it.each([
    [1],
    ['yes'],
    [{}],
  ])('a truthy non-boolean isCrashed() (%j) is NOT read as crashed', (v) => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = crashable(1);
    (a.sender as { isCrashed: () => unknown }).isCrashed = () => v;
    hello(ipc, a.sender);
    a.sent.length = 0;
    control.pause();
    expect(a.sent).toHaveLength(1);
  });

  it('rendererGone forgets EVERY sender sharing the id (does not stop at the first)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    hello(ipc, crashable(3).sender);
    hello(ipc, crashable(3).sender);
    hello(ipc, crashable(4).sender);
    control.rendererGone(3);
    expect(control.rendererCount).toBe(1);
  });

  it('the hello reply is sent even if isCrashed() is stale-true (the hello proves the frame is alive)', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = crashable(1);
    a.setCrashed(true);
    hello(ipc, a.sender);
    expect(a.sent).toHaveLength(1);
  });
});

// The one-shot `destroyed` subscription must not outlive the control: each cycle used to leave one per window.
describe('stop() releases the destroyed subscriptions', () => {
  function emitterSender(id: number, mode: 'removeListener' | 'off' | 'none' = 'removeListener') {
    const listeners: Array<() => void> = [];
    const sender: Record<string, unknown> = {
      id,
      send: vi.fn(),
      once: (_e: string, l: () => void) => listeners.push(l),
    };
    const remove = (_e: string, l: () => void) => {
      const i = listeners.indexOf(l);
      if (i >= 0) listeners.splice(i, 1);
    };
    if (mode !== 'none') sender[mode] = remove;
    return { sender: sender as ControlSenderLike, listeners };
  }
  const hello = (ipc: ReturnType<typeof fakeIpcMain>, s: ControlSenderLike) =>
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: s }, encodeHello());

  it.each([
    'removeListener',
    'off',
  ] as const)('removes the listener from every sender via %s', (mode) => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = emitterSender(1, mode);
    const b = emitterSender(2, mode);
    hello(ipc, a.sender);
    hello(ipc, b.sender);
    expect(a.listeners).toHaveLength(1);
    control.stop();
    expect(a.listeners).toHaveLength(0);
    expect(b.listeners).toHaveLength(0);
  });

  it('prefers removeListener over off', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = emitterSender(1);
    const off = vi.fn();
    (a.sender as { off?: unknown }).off = off;
    hello(ipc, a.sender);
    control.stop();
    expect(off).not.toHaveBeenCalled();
    expect(a.listeners).toHaveLength(0);
  });

  it('a sender without a remover, or whose remover throws, never breaks stop() or the others', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const none = emitterSender(1, 'none');
    const hostile = emitterSender(2);
    (hostile.sender as { removeListener: () => void }).removeListener = () => {
      throw new Error('gone');
    };
    const ok = emitterSender(3);
    hello(ipc, none.sender);
    hello(ipc, hostile.sender);
    hello(ipc, ok.sender);
    expect(() => control.stop()).not.toThrow();
    expect(ok.listeners).toHaveLength(0);
  });

  it('a sender without `once` is never tracked (nothing would drop the entry), so stop() does not touch it', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const spy = vi.fn();
    const sender = { id: 1, send: vi.fn(), removeListener: spy } as ControlSenderLike;
    hello(ipc, sender);
    expect(control.rendererCount).toBe(1); // still registered and addressed
    control.stop();
    expect(spy).not.toHaveBeenCalled();
  });

  it('a second stop() does not release again', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = emitterSender(1);
    const spy = vi.fn();
    (a.sender as { removeListener: unknown }).removeListener = spy;
    hello(ipc, a.sender);
    control.stop();
    control.stop();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a destroyed sender is no longer tracked, so stop() does not touch it again', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = emitterSender(1);
    const spy = vi.fn();
    (a.sender as { removeListener: unknown }).removeListener = spy;
    hello(ipc, a.sender);
    a.listeners[0]?.(); // destroyed fires
    control.stop();
    expect(spy).not.toHaveBeenCalled();
  });

  it('a crash + reload rejoin keeps exactly one subscription, released by stop()', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's' });
    control.start();
    const a = emitterSender(1);
    hello(ipc, a.sender);
    control.rendererGone(1);
    hello(ipc, a.sender);
    expect(a.listeners).toHaveLength(1);
    control.stop();
    expect(a.listeners).toHaveLength(0);
  });
});

describe('checkout(windowId) — one window only', () => {
  const setup = () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const a = fakeSender(1);
    const b = fakeSender(2);
    for (const sender of [a.sender, b.sender]) {
      ipc.emit(BUGSEE_HELLO_CHANNEL, { sender }, encodeHello());
    }
    return { control, a, b };
  };
  const after = (r: { sent: Array<{ raw: string }> }) =>
    r.sent.slice(1).map((m) => decodeControl(m.raw)?.command);

  it('asks only the renderer of that window', () => {
    const { control, a, b } = setup();
    control.checkout(2);
    expect(after(a)).toEqual([]);
    expect(after(b)).toEqual(['checkout']);
  });

  it('asks nobody for a window that is not registered', () => {
    const { control, a, b } = setup();
    control.checkout(99);
    expect([...after(a), ...after(b)]).toEqual([]);
  });

  it('says whether a window has a registered renderer', () => {
    const { control } = setup();
    expect(control.hasRenderer(1)).toBe(true);
    expect(control.hasRenderer(99)).toBe(false);
  });

  it('does not count a destroyed renderer as registered', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({ ipcMain: ipc.ipcMain, sessionId: 's1' });
    control.start();
    const gone = { ...fakeSender(4), destroyed: false };
    const sender = Object.assign(gone.sender, { isDestroyed: () => gone.destroyed });
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender }, encodeHello());
    expect(control.hasRenderer(4)).toBe(true);
    gone.destroyed = true;
    expect(control.hasRenderer(4)).toBe(false);
  });
});

describe('onRendererLeft', () => {
  const setup = () => {
    const ipc = fakeIpcMain();
    const left: number[] = [];
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      onRendererLeft: (id) => left.push(id),
    });
    control.start();
    return { ipc, control, left };
  };

  it('is told when a renderer is destroyed', () => {
    const { ipc, left } = setup();
    const destroyed: Array<() => void> = [];
    const r = fakeSender(5);
    (r.sender as { once?: (e: string, l: () => void) => void }).once = (_e, l) => destroyed.push(l);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    destroyed[0]?.();
    expect(left).toEqual([5]);
  });

  it('is told when a renderer process is gone', () => {
    const { ipc, control, left } = setup();
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: fakeSender(6).sender }, encodeHello());
    control.rendererGone(6);
    expect(left).toEqual([6]);
  });

  it('is not told for a sender without an id, and a throwing callback never breaks the control', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      onRendererLeft: () => {
        throw new Error('host broke');
      },
    });
    control.start();
    const anonymous = fakeSender(1);
    delete (anonymous.sender as { id?: number }).id;
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: anonymous.sender }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: fakeSender(2).sender }, encodeHello());
    expect(() => control.rendererGone(2)).not.toThrow();
    expect(control.rendererCount).toBe(1);
  });

  it('survives a sender whose id cannot be read when it is destroyed, and still re-evaluates', () => {
    const ipc = fakeIpcMain();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's1',
      onRendererLeft: () => {},
    });
    control.start();
    const destroyed: Array<() => void> = [];
    const r = fakeSender(5);
    Object.defineProperty(r.sender, 'id', {
      get() {
        throw new Error('destroyed object');
      },
    });
    (r.sender as { once?: (e: string, l: () => void) => void }).once = (_e, l) => destroyed.push(l);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: r.sender }, encodeHello());
    expect(() => destroyed[0]?.()).not.toThrow();
    expect(control.rendererCount).toBe(0);
  });

  it('a throwing onRendererLeft told to an onError that throws, or that rejects: nothing escapes, nothing is left unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      let told = 0;
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (): void => {
          told++;
          throw new Error('sink throws');
        },
        async (): Promise<void> => {
          told++;
          throw new Error('sink rejects');
        },
      ];
      for (const onError of sinks) {
        const ipc = fakeIpcMain();
        const control = createElectronMainControl({
          ipcMain: ipc.ipcMain,
          sessionId: 's1',
          onRendererLeft: () => {
            throw new Error('host broke');
          },
          onError,
        });
        control.start();
        ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: fakeSender(2).sender }, encodeHello());
        expect(() => control.rendererGone(2)).not.toThrow();
        expect(control.rendererCount).toBe(0);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toBe(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });
});

// Round 22: the hello listener runs inside the APP's `ipcMain.emit`, and rendererGone / hasRenderer read each
// registered sender's id. An unreadable event / sender (a throwing getter, a destroyed webContents whose `id` throws)
// threw out of `emit` (skipping the app's own listeners after this one) or out of the app's `render-process-gone`.
describe('hostile hello events and senders never throw', () => {
  const hostile = <T extends object>(target: T, key: string): T =>
    Object.defineProperty(target, key, {
      get() {
        throw new Error(`${key} getter`);
      },
    });

  it("a hello whose event or sender cannot be read is reported, never thrown out of the app's emit", () => {
    const ipcMain = new EventEmitter();
    const onError = vi.fn();
    const control = createElectronMainControl({
      ipcMain: ipcMain as never,
      sessionId: 's',
      onError,
    });
    control.start();
    const after = vi.fn();
    ipcMain.on(BUGSEE_HELLO_CHANNEL, after);
    const throwingOnce = {
      id: 3,
      send: vi.fn(),
      once: () => {
        throw new Error('once');
      },
    };
    expect(() =>
      ipcMain.emit(BUGSEE_HELLO_CHANNEL, hostile({}, 'sender'), encodeHello()),
    ).not.toThrow();
    expect(() =>
      ipcMain.emit(BUGSEE_HELLO_CHANNEL, { sender: throwingOnce }, encodeHello()),
    ).not.toThrow();
    expect(after).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'sender getter',
      'once',
    ]);
  });

  it('rendererGone / hasRenderer skip a sender whose id cannot be read, and still act on the others', () => {
    const ipc = fakeIpcMain();
    const onRendererLeft = vi.fn();
    const control = createElectronMainControl({
      ipcMain: ipc.ipcMain,
      sessionId: 's',
      onRendererLeft,
    });
    control.start();
    const dead = hostile({ send: vi.fn() }, 'id');
    const live = fakeSender(5);
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: dead as never }, encodeHello());
    ipc.emit(BUGSEE_HELLO_CHANNEL, { sender: live.sender }, encodeHello());
    expect(control.hasRenderer(5)).toBe(true);
    expect(control.hasRenderer(6)).toBe(false);
    expect(() => control.rendererGone(5)).not.toThrow();
    expect(onRendererLeft).toHaveBeenCalledExactlyOnceWith(5);
    expect(control.hasRenderer(5)).toBe(false);
    expect(control.rendererCount).toBe(1); // the unreadable one stays until its `destroyed`
  });
});

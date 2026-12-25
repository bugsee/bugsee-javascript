import type { BrowserProbe } from '@bugsee/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchRenderer } from './launch-renderer';
import type { BugseeElectronBridge } from './preload-bridge';
import { encodeControl } from './protocol';

// A renderer's report path is an INJECTED trigger pipeline (it forwards the incident to main), so
// core's assembly step — where `ReportHandler.after` used to run — never executes there. The application's
// `after` handler must still run, on the renderer's REAL browser client, before the incident is forwarded.

const probe: BrowserProbe = {
  userAgent: () => 'Mozilla/5.0 (Macintosh) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const fakeWindow = (): Window =>
  ({ addEventListener() {}, removeEventListener() {} }) as unknown as Window;

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('launchRenderer — ReportHandler.after on the injected renderer pipeline', () => {
  const launchReal = async () => {
    const posted: string[] = [];
    let control: ((raw: string) => void) | undefined;
    const bridge: BugseeElectronBridge = {
      post: (raw) => posted.push(raw),
      sendHello: () => {},
      onControl: (handler) => {
        control = handler;
      },
    };
    const client = await launchRenderer('tok', {
      bridge,
      carrier: {},
      window: fakeWindow(),
      transport: vi.fn(async () => ({ status: 200, headers: {}, body: new Uint8Array() })),
      systemProbe: probe,
      systemMetricsSampler: () => [],
      captureNetwork: false,
      replay: false,
      deviceIdEnv: {
        localStorage: { getItem: () => 'dev', setItem: () => {}, removeItem: () => {} },
        randomUUID: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
      },
    } as never);
    const handshake = (): void =>
      control?.(encodeControl({ command: 'session', sessionId: 'main-session', blackout: false }));
    return { client, posted, handshake, control: (raw: string) => control?.(raw) };
  };

  it('runs once, BEFORE the incident is forwarded to main, and the forwarded incident carries its edits', async () => {
    const { client, posted, handshake } = await launchReal();
    handshake(); // the pipeline only delivers once main has assigned the session
    const seenAtAfter: number[] = [];
    client.setReportHandler({
      after: (request) => {
        seenAtAfter.push(posted.filter((raw) => raw.includes('renderer boom')).length);
        request.report.labels = ['edited-by-after'];
      },
    });
    await client.logException(new Error('renderer boom'));
    expect(seenAtAfter).toEqual([0]); // called once, and nothing of the incident had crossed yet
    const forwarded = posted.filter((raw) => raw.includes('renderer boom'));
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded.join('')).toContain('edited-by-after');
    await client.stop();
  });

  it('is also called when the pipeline cannot deliver yet (before the handshake): the report is held, then delivered', async () => {
    const { client, posted, handshake } = await launchReal();
    const after = vi.fn();
    client.setReportHandler({ after });
    const pending = client.logException(new Error('early boom'));
    await Promise.resolve();
    expect(posted.filter((raw) => raw.includes('early boom'))).toEqual([]); // held, not lost
    handshake();
    await pending;
    expect(after).toHaveBeenCalledTimes(1);
    expect(posted.some((raw) => raw.includes('early boom'))).toBe(true);
    await client.stop();
  });
  it('stop() before the handshake fails the held incident at once (real core drains pending reports first)', async () => {
    const { client, posted } = await launchReal();
    // Fake timers (#795): nothing advances them, so the 10 s handshake timeout can never be what releases the held incident. If stop() waited
    // for it, this would hang to the test timeout instead of failing on a machine-load-dependent wall-clock bound.
    vi.useFakeTimers();
    try {
      const pending = client.logException(new Error('stop boom'));
      await client.stop();
      expect(await pending).toEqual({ ok: false });
    } finally {
      vi.useRealTimers();
    }
    expect(posted.some((raw) => raw.includes('stop boom'))).toBe(false);
  });

  // #336: the renderer's launch holds a logged report for one task (the crash of the same task may upgrade it).
  it('with a LIVE session a logged report is held for one task, then posted to main', async () => {
    const { client, posted, handshake } = await launchReal();
    handshake();
    const pending = client.logException(new Error('live boom'));
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
    expect(posted.some((raw) => raw.includes('live boom'))).toBe(false); // held: one task has not passed
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posted.some((raw) => raw.includes('live boom'))).toBe(true);
    expect(await pending).toEqual({ ok: true });
    await client.stop();
  });

  it('with a LIVE session, logException then stop() posts the held report to main before stop() returns', async () => {
    const { client, posted, handshake } = await launchReal();
    handshake();
    const pending = client.logException(new Error('stop live boom'));
    const stopping = client.stop();
    // Released by stop() and handed on in the same turn: posted before anything is awaited.
    expect(posted.some((raw) => raw.includes('stop live boom'))).toBe(true);
    await stopping;
    expect(await pending).toEqual({ ok: true });
  });

  it('a main control stop before the handshake also fails the held incident at once', async () => {
    const { client, control } = await launchReal();
    const pending = client.logException(new Error('ctl boom'));
    control(encodeControl({ command: 'stop' }));
    expect(await pending).toEqual({ ok: false });
  });
});

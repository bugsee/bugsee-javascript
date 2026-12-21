import { describe, expect, it, vi } from 'vitest';
import {
  createWebRtcSource,
  iceServerLabel,
  STATS_TIMEOUT_MS,
  summarizeStats,
  webRtcSourceFor,
  worstOf,
} from './webrtc-source';

type Listener = (event: unknown) => void;

class FakePc {
  connectionState: unknown = 'new';
  iceConnectionState: unknown = 'new';
  stats: unknown = new Map();
  getStatsCalls = 0;
  readonly listeners = new Map<string, Set<Listener>>();
  constructor(public readonly args: unknown[] = []) {}
  addEventListener(type: string, l: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(l);
  }
  removeEventListener(type: string, l: Listener) {
    this.listeners.get(type)?.delete(l);
  }
  fire(type: string, event: unknown = {}) {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(event);
  }
  count() {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
  getStats() {
    this.getStatsCalls++;
    return Promise.resolve(this.stats);
  }
  static generateCertificate = 'static';
}

const reportOf = (...stats: Array<Record<string, unknown>>) =>
  new Map(stats.map((s, i) => [String(s.id ?? i), s]));

function setup() {
  const win: Record<string, unknown> = { RTCPeerConnection: FakePc };
  const source = createWebRtcSource(win);
  const states: unknown[] = [];
  const errors: unknown[] = [];
  const offs = [
    source.on('state', (s) => states.push(s)),
    source.on('iceerror', (e) => errors.push(e)),
  ];
  const make = () => new (win.RTCPeerConnection as typeof FakePc)();
  return { win, source, states, errors, offs, make };
}

describe('iceServerLabel', () => {
  it.each([
    ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478'],
    ['STUN:stun.example.com', 'stun:stun.example.com'],
    ['turns://turn.example.com:5349', 'turns:turn.example.com:5349'],
    ['stun:203.0.113.7:3478', 'stun:<address>:3478'],
    ['turn:[2001:db8::1]:3478', 'turn:<address>:3478'],
    ['turn:[2001:db8::1]', 'turn:<address>'],
    ['turn:turn.example.com?transport=tcp', 'turn:turn.example.com'],
    ['turn:3232235777:3478', 'turn:<address>:3478'],
    ['turn:10.1', 'turn:<address>'],
    ['turn:0x7f000001', 'turn:<address>'],
    ['turn:0x7f.0x0.0x0.0x1:3478', 'turn:<address>:3478'],
    ['turn:192.0x0.0.1', 'turn:<address>'],
    ['turn:10.0.0.0x1', 'turn:<address>'],
  ])('%s -> %s', (input, expected) => {
    expect(iceServerLabel(input)).toBe(expected);
  });

  it('is undefined for anything that is not an ICE server address, and clips a long host', () => {
    expect(iceServerLabel('https://example.com')).toBeUndefined();
    expect(iceServerLabel(42)).toBeUndefined();
    // userinfo, params and an unbracketed IPv6 are not clean server addresses: nothing is kept
    expect(iceServerLabel('turn:user@203.0.113.7:3478')).toBeUndefined();
    expect(iceServerLabel('turn:203.0.113.7;x')).toBeUndefined();
    expect(iceServerLabel('turn:alice:1234@turn.example.com')).toBeUndefined(); // a numeric password reads as a port
    expect(iceServerLabel('stun:2001:db8::1')).toBeUndefined();
    expect(iceServerLabel(`turn:${'h'.repeat(300)}`)).toBe(`turn:${'h'.repeat(100)}`);
  });
});

describe('summarizeStats', () => {
  const pair = (extra: Record<string, unknown> = {}) => ({
    type: 'candidate-pair',
    state: 'succeeded',
    nominated: true,
    currentRoundTripTime: 0.0425,
    availableOutgoingBitrate: 1234567.8,
    // never read: addresses live on the candidates these ids point to
    localCandidateId: 'L',
    remoteCandidateId: 'R',
    ...extra,
  });

  it('reads rtt, bitrate and jitter, and rounds', () => {
    const out = summarizeStats(
      reportOf(pair(), {
        type: 'inbound-rtp',
        id: 'a',
        jitter: 0.0123,
        packetsLost: 0,
        packetsReceived: 100,
      }),
      new Map(),
    );
    expect(out).toStrictEqual({
      rttMs: 42.5,
      outgoingBitrateBps: 1234568,
      jitterMs: 12.3,
      lossPct: 0,
    });
  });

  it('turns cumulative counters into an interval loss figure per stream', () => {
    const previous = new Map();
    const a = (lost: number, received: number) => ({
      type: 'inbound-rtp',
      id: 'a',
      packetsLost: lost,
      packetsReceived: received,
    });
    expect(summarizeStats(reportOf(a(10, 90)), previous)?.lossPct).toBe(10);
    // second sample: +5 lost, +95 received -> 5%
    expect(summarizeStats(reportOf(a(15, 185)), previous)?.lossPct).toBe(5);
    // a quiet interval has no figure
    expect(summarizeStats(reportOf(a(15, 185)), previous)).toBeUndefined();
    // a counter reset never goes negative
    expect(summarizeStats(reportOf(a(0, 10)), previous)).toBeUndefined();
  });

  it('takes the worst across several streams of one kind, and the larger of inbound and remote loss', () => {
    const out = summarizeStats(
      reportOf(
        { type: 'inbound-rtp', id: 'a', jitter: 0.03 },
        { type: 'inbound-rtp', id: 'b', jitter: 0.01 },
        {
          type: 'remote-inbound-rtp',
          id: 'c',
          fractionLost: 0.3,
          jitter: 0.02,
          roundTripTime: 0.2,
        },
        {
          type: 'remote-inbound-rtp',
          id: 'd',
          fractionLost: 0.1,
          jitter: 0.04,
          roundTripTime: 0.05,
        },
      ),
      new Map(),
    );
    expect(out).toStrictEqual({ rttMs: 200, lossPct: 30, jitterMs: 40 });
    // inbound loss higher than remote loss wins
    expect(
      summarizeStats(
        reportOf(
          { type: 'inbound-rtp', id: 'a', packetsLost: 50, packetsReceived: 50 },
          { type: 'remote-inbound-rtp', id: 'c', fractionLost: 0.1 },
        ),
        new Map(),
      )?.lossPct,
    ).toBe(50);
    // and the order of the streams does not matter
    expect(
      summarizeStats(
        reportOf(
          {
            type: 'remote-inbound-rtp',
            id: 'd',
            fractionLost: 0.1,
            jitter: 0.04,
            roundTripTime: 0.05,
          },
          {
            type: 'remote-inbound-rtp',
            id: 'c',
            fractionLost: 0.3,
            jitter: 0.02,
            roundTripTime: 0.2,
          },
        ),
        new Map(),
      ),
    ).toStrictEqual({ rttMs: 200, lossPct: 30, jitterMs: 40 });
  });

  it('a negative packetsLost never poisons the next interval', () => {
    const previous = new Map();
    const a = (lost: number, received: number) => ({
      type: 'inbound-rtp',
      id: 'a',
      packetsLost: lost,
      packetsReceived: received,
    });
    summarizeStats(reportOf(a(-5, 100)), previous);
    expect(previous.get('a')).toStrictEqual({ lost: 0, received: 100 });
    expect(summarizeStats(reportOf(a(10, 190)), previous)?.lossPct).toBe(10);
  });

  it('rounds loss to two decimals, and clamps a lost counter that went backwards', () => {
    const previous = new Map();
    const a = (lost: number, received: number) => ({
      type: 'inbound-rtp',
      id: 'a',
      packetsLost: lost,
      packetsReceived: received,
    });
    expect(summarizeStats(reportOf(a(1, 2)), previous)?.lossPct).toBe(33.33);
    // lost fell (a reset) while received grew: no negative loss
    expect(summarizeStats(reportOf(a(0, 12)), previous)?.lossPct).toBe(0);
    // and it never subtracts from another stream's loss
    const prev2 = new Map();
    summarizeStats(reportOf(a(1, 2)), prev2);
    const b = { type: 'inbound-rtp', id: 'b', packetsLost: 10, packetsReceived: 90 };
    expect(summarizeStats(reportOf(a(0, 12), b), prev2)?.lossPct).toBe(9.09);
  });

  it('writes a real zero (a loopback rtt, no jitter) and not a gap', () => {
    expect(
      summarizeStats(
        reportOf(pair({ currentRoundTripTime: 0 }), { type: 'inbound-rtp', id: 'j', jitter: 0 }),
        new Map(),
      ),
    ).toStrictEqual({ rttMs: 0, outgoingBitrateBps: 1234568, jitterMs: 0 });
  });

  it('prefers the pair the transport says is selected', () => {
    const out = summarizeStats(
      reportOf(
        pair({ id: 'a', currentRoundTripTime: 0.001 }),
        pair({ id: 'b', currentRoundTripTime: 0.009, availableOutgoingBitrate: 77 }),
        { type: 'transport', selectedCandidatePairId: 'b' },
      ),
      new Map(),
    );
    expect(out).toStrictEqual({ rttMs: 9, outgoingBitrateBps: 77 });
    // an id that matches nothing falls back to the nominated pair
    expect(
      summarizeStats(
        reportOf(pair({ id: 'a' }), { type: 'transport', selectedCandidatePairId: 'zzz' }),
        new Map(),
      )?.rttMs,
    ).toBe(42.5);
  });

  it('ignores a pair that did not succeed even when nominated', () => {
    expect(
      summarizeStats(
        reportOf(pair({ state: 'in-progress', currentRoundTripTime: 0.5 })),
        new Map(),
      ),
    ).toBeUndefined();
  });

  it('sums streams and treats negative packetsLost as 0', () => {
    const previous = new Map();
    const out = summarizeStats(
      reportOf(
        { type: 'inbound-rtp', id: 'a', packetsLost: 10, packetsReceived: 90 },
        { type: 'inbound-rtp', id: 'b', packetsLost: -3, packetsReceived: 100 },
      ),
      previous,
    );
    expect(out?.lossPct).toBe(5);
  });

  it('forgets a stream that left the report, and never an ongoing one, however many come and go', () => {
    const previous = new Map();
    const live = (lost: number, received: number) => ({
      type: 'inbound-rtp',
      id: 'live',
      packetsLost: lost,
      packetsReceived: received,
    });
    summarizeStats(reportOf(live(100, 900)), previous);
    // 300 short-lived streams, each seen once, alongside the live one
    for (let i = 0; i < 300; i++) {
      summarizeStats(
        reportOf(live(100, 900 + i), {
          type: 'inbound-rtp',
          id: `t${i}`,
          packetsLost: 1,
          packetsReceived: 1,
        }),
        previous,
      );
    }
    // only what the last report listed is remembered
    expect([...previous.keys()].sort()).toEqual(['live', 't299']);
    // a real burst on the live stream is measured against its own last sample: 50 lost of the 100 new packets
    expect(summarizeStats(reportOf(live(150, 1249)), previous)?.lossPct).toBe(50);
    // a stream absent from one report is measured from the start of the connection when it returns
    summarizeStats(
      reportOf({ type: 'inbound-rtp', id: 'other', packetsLost: 0, packetsReceived: 10 }),
      previous,
    );
    expect([...previous.keys()]).toEqual(['other']);
    expect(summarizeStats(reportOf(live(1, 3)), previous)?.lossPct).toBe(25);
  });

  it('keeps the counters of every stream a full report lists, for the next interval figure', () => {
    const previous = new Map();
    const at = (lost: number, received: number) =>
      reportOf(
        ...Array.from({ length: 200 }, (_, i) => ({
          type: 'inbound-rtp',
          id: `s${i}`,
          packetsLost: lost,
          packetsReceived: received,
        })),
      );
    summarizeStats(at(1, 9), previous);
    expect(previous.size).toBe(200);
    // each stream lost 1 of 11 since the last sample: an interval figure, not the whole connection
    expect(summarizeStats(at(2, 19), previous)?.lossPct).toBe(9.09);
    expect(previous.size).toBe(200);
  });

  it('uses the remote report for loss, jitter and a fallback rtt; the larger loss wins', () => {
    const out = summarizeStats(
      reportOf(
        { type: 'remote-inbound-rtp', fractionLost: 0.2, jitter: 0.05, roundTripTime: 0.1 },
        { type: 'inbound-rtp', id: 'a', packetsLost: 1, packetsReceived: 99 },
      ),
      new Map(),
    );
    expect(out).toStrictEqual({ rttMs: 100, lossPct: 20, jitterMs: 50 });
    // the candidate pair's rtt is preferred
    expect(
      summarizeStats(
        reportOf(pair({ availableOutgoingBitrate: undefined }), {
          type: 'remote-inbound-rtp',
          roundTripTime: 0.9,
        }),
        new Map(),
      )?.rttMs,
    ).toBe(42.5);
  });

  it('picks the nominated succeeded pair, preferring the selected one', () => {
    const out = summarizeStats(
      reportOf(
        pair({ id: '1', currentRoundTripTime: 0.001, state: 'failed' }),
        pair({ id: '2', currentRoundTripTime: 0.002, nominated: false }),
        pair({ id: '3', currentRoundTripTime: 0.003 }),
        pair({ id: '4', currentRoundTripTime: 0.004, nominated: false, selected: true }),
        pair({ id: '5', currentRoundTripTime: 0.005 }),
      ),
      new Map(),
    );
    expect(out?.rttMs).toBe(4);
  });

  it('treats a zero bandwidth estimate (the value before the first estimate) as not reported', () => {
    const out = summarizeStats(
      reportOf(pair({ currentRoundTripTime: 0.01, availableOutgoingBitrate: 0 })),
      new Map(),
    );
    expect(out).toStrictEqual({ rttMs: 10 });
    expect(
      summarizeStats(reportOf(pair({ availableOutgoingBitrate: 0.4 })), new Map())
        ?.outgoingBitrateBps,
    ).toBeUndefined();
  });

  it('caps loss at 100 and ignores non-finite, negative and mistyped values', () => {
    expect(
      summarizeStats(reportOf({ type: 'remote-inbound-rtp', fractionLost: 7 }), new Map())?.lossPct,
    ).toBe(100);
    expect(
      summarizeStats(
        reportOf(
          pair({ currentRoundTripTime: -1, availableOutgoingBitrate: Number.NaN }),
          {
            type: 'inbound-rtp',
            id: 'x',
            jitter: 'bad',
            packetsLost: Number.POSITIVE_INFINITY,
            packetsReceived: 1,
          },
          { type: 'inbound-rtp', packetsLost: 1, packetsReceived: 1 },
          { type: 'inbound-rtp', id: 'y', packetsLost: 1 },
          { type: 'inbound-rtp', id: 'z', packetsReceived: 1 },
          { type: 'inbound-rtp', id: 'n', packetsLost: Number.NaN, packetsReceived: 1 },
        ),
        new Map(),
      ),
    ).toBeUndefined();
  });

  it('is undefined for a report that is not iterable or has nothing', () => {
    expect(summarizeStats(undefined, new Map())).toBeUndefined();
    expect(summarizeStats({}, new Map())).toBeUndefined();
    expect(
      summarizeStats(
        new Map([
          ['a', null as never],
          ['b', 5 as never],
          ['c', { type: 'codec' }],
        ]),
        new Map(),
      ),
    ).toBeUndefined();
  });

  it('never exposes anything but the four numbers', () => {
    const out = summarizeStats(
      reportOf(
        pair({
          address: '10.0.0.5',
          candidate: 'candidate:1 1 udp 1 10.0.0.5 5000 typ host',
          ip: '10.0.0.5',
        }),
      ),
      new Map(),
    );
    expect(Object.keys(out ?? {}).sort()).toEqual(['outgoingBitrateBps', 'rttMs']);
    expect(JSON.stringify(out)).not.toContain('10.0.0.5');
  });
});

describe('worstOf', () => {
  it('takes the largest rtt, loss and jitter and the smallest bitrate', () => {
    expect(
      worstOf([
        { rttMs: 10, lossPct: 5, jitterMs: 3, outgoingBitrateBps: 900 },
        undefined,
        { rttMs: 40, lossPct: 1, jitterMs: 9, outgoingBitrateBps: 500 },
        { lossPct: 2 },
      ]),
    ).toStrictEqual({ rttMs: 40, lossPct: 5, jitterMs: 9, outgoingBitrateBps: 500 });
  });
  it('is undefined with nothing', () => {
    expect(worstOf([])).toBeUndefined();
    expect(worstOf([undefined, {}])).toBeUndefined();
  });
});

describe('WebRtcSource', () => {
  it('wraps the constructor only while subscribed and restores it', () => {
    const { win, offs, source } = setup();
    expect(win.RTCPeerConnection).not.toBe(FakePc);
    for (const off of offs) off();
    expect(win.RTCPeerConnection).toBe(FakePc);
    source.start();
    expect(win.RTCPeerConnection).not.toBe(FakePc);
    source.stop();
    expect(win.RTCPeerConnection).toBe(FakePc);
  });

  it('keeps the application semantics: instance, statics, arguments, subclassing, errors', () => {
    const { win } = setup();
    const Wrapped = win.RTCPeerConnection as typeof FakePc;
    const pc = new Wrapped([{ iceServers: [] }] as never);
    expect(pc).toBeInstanceOf(FakePc);
    expect(pc).toBeInstanceOf(Wrapped);
    expect(pc.args).toEqual([{ iceServers: [] }]);
    expect(Wrapped.generateCertificate).toBe('static');
    class Sub extends Wrapped {}
    const sub = new Sub();
    expect(sub).toBeInstanceOf(Sub);
    expect(sub.count()).toBe(3);
    class Throws {
      constructor() {
        throw new Error('bad config');
      }
    }
    const w2: Record<string, unknown> = { RTCPeerConnection: Throws };
    const s2 = createWebRtcSource(w2);
    s2.on('state', () => {});
    expect(() => new (w2.RTCPeerConnection as typeof Throws)()).toThrow('bad config');
  });

  it('wraps the prefixed alias too, with one shared proxy for one original', () => {
    const win: Record<string, unknown> = {
      RTCPeerConnection: FakePc,
      webkitRTCPeerConnection: FakePc,
    };
    const source = createWebRtcSource(win);
    const off = source.on('state', () => {});
    expect(win.webkitRTCPeerConnection).toBe(win.RTCPeerConnection);
    expect(win.RTCPeerConnection).not.toBe(FakePc);
    off();
    expect(win.webkitRTCPeerConnection).toBe(FakePc);
    const win2: Record<string, unknown> = { webkitRTCPeerConnection: FakePc };
    const s2 = createWebRtcSource(win2);
    s2.on('state', () => {});
    expect(win2.webkitRTCPeerConnection).not.toBe(FakePc);
  });

  it('does not undo a wrapper someone else installed on top of ours', () => {
    const { win, offs } = setup();
    const other = function Other() {};
    win.RTCPeerConnection = other;
    for (const off of offs) off();
    expect(win.RTCPeerConnection).toBe(other);
  });

  it('reports a window whose property cannot be written or read, and does nothing', () => {
    const onError = vi.fn();
    const frozen = Object.freeze({ RTCPeerConnection: FakePc });
    const s1 = createWebRtcSource(frozen, onError);
    const off1 = s1.on('state', () => {});
    off1();
    expect(onError).toHaveBeenCalled();
    const hostile = {
      get RTCPeerConnection(): unknown {
        throw new Error('blocked');
      },
    };
    const s2 = createWebRtcSource(hostile, onError);
    expect(() => s2.on('state', () => {})()).not.toThrow();
    // restore failure: a property that turns read-only after wrapping
    const w: Record<string, unknown> = { RTCPeerConnection: FakePc };
    const s3 = createWebRtcSource(w, onError);
    const off3 = s3.on('state', () => {});
    const proxy = w.RTCPeerConnection;
    Object.defineProperty(w, 'RTCPeerConnection', {
      value: proxy,
      writable: false,
      configurable: true,
    });
    onError.mockClear();
    off3();
    expect(onError).toHaveBeenCalled();
    // a throwing reporter never escapes
    const s4 = createWebRtcSource(Object.freeze({ RTCPeerConnection: FakePc }), () => {
      throw new Error('reporter');
    });
    expect(() => s4.on('state', () => {})()).not.toThrow();
  });

  it('emits connection and ICE state changes, and untracks a closed connection', () => {
    const { make, states } = setup();
    const pc = make();
    pc.connectionState = 'connected';
    pc.fire('connectionstatechange');
    pc.iceConnectionState = 'checking';
    pc.fire('iceconnectionstatechange');
    pc.connectionState = 'failed';
    pc.fire('connectionstatechange');
    expect(states).toStrictEqual([
      { kind: 'peer', state: 'connected' },
      { kind: 'ice', state: 'checking' },
      { kind: 'peer', state: 'failed' },
    ]);
    expect(pc.count()).toBe(3);
    pc.connectionState = 'closed';
    pc.fire('connectionstatechange');
    expect(pc.count()).toBe(0);
    const pc2 = make();
    pc2.iceConnectionState = 'closed';
    pc2.fire('iceconnectionstatechange');
    expect(pc2.count()).toBe(0);
  });

  it('ignores unknown states, script-dispatched events and a throwing getter', () => {
    const { make, states } = setup();
    const pc = make();
    pc.connectionState = 'weird';
    pc.fire('connectionstatechange');
    pc.iceConnectionState = 7;
    pc.fire('iceconnectionstatechange');
    pc.connectionState = 'failed';
    pc.fire('connectionstatechange', { isTrusted: false });
    Object.defineProperty(pc, 'connectionState', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(() => pc.fire('connectionstatechange')).not.toThrow();
    expect(states).toEqual([]);
  });

  it('reports icecandidateerror as code, text and a label: never the address or port', () => {
    const { make, errors } = setup();
    const pc = make();
    pc.fire('icecandidateerror', {
      errorCode: 701,
      errorText: 'x'.repeat(500),
      url: 'turn:203.0.113.9:3478?transport=udp',
      address: '192.168.1.20',
      port: 54321,
    });
    pc.fire('icecandidateerror', { errorCode: Number.NaN, url: 'https://nope' });
    pc.fire('icecandidateerror', {
      errorText: 'auth failed password=hunter2secret for turn://user:pw@turn.example.com',
    });
    pc.fire('icecandidateerror', {
      errorText: 'allocate failed from 192.168.1.20 to [2001:db8::1] via 2001:db8:0:1::7',
    });
    pc.fire('icecandidateerror', {
      errorText:
        'a ::ffff:192.168.1.10 b [::ffff:10.0.0.5]:3478 c 64:ff9b::192.0.2.33 d host_10.0.0.1 e addr172.16.0.9 f 10.0.0.1_x g 10.0.0.5. h 192.168.1.20.. i x.172.16.0.1',
    });
    pc.fire('icecandidateerror', {
      errorText: 'full 2001:db8:1:2:3:4:5:6 and 1:2:3:4:5:6:1.2.3.4 end',
    });
    pc.fire('icecandidateerror', { errorText: 'build 1.2.3.4.5 ok' });
    pc.fire('icecandidateerror', { errorCode: 701, isTrusted: false });
    expect(errors).toStrictEqual([
      { errorCode: 701, errorText: 'x'.repeat(128), url: 'turn:<address>:3478' },
      {},
      { errorText: expect.any(String) },
      { errorText: 'allocate failed from <address> to <address> via <address>' },
      {
        errorText:
          'a <address> b <address>:3478 c <address> d host_<address> e addr<address> f <address>_x g <address>. h <address>.. i x.<address>',
      },
      { errorText: 'full <address> and <address> end' },
      { errorText: 'build 1.2.3.4.5 ok' },
    ]);
    expect(JSON.stringify(errors)).not.toMatch(/192\.168|54321|203\.0\.113/);
    // the free text is scrubbed of secrets and addresses before it is kept
    expect(JSON.stringify(errors)).not.toMatch(/hunter2secret|user:pw|192\.168|2001:db8/);
  });

  it('follows at most 20 connections and tolerates an object without addEventListener', () => {
    const { make } = setup();
    const first = Array.from({ length: 20 }, () => make());
    expect(first.every((p) => p.count() === 3)).toBe(true);
    for (const p of first) p.connectionState = 'connected'; // live calls are never displaced
    expect(make().count()).toBe(0);
    class Plain {}
    const w: Record<string, unknown> = { RTCPeerConnection: Plain };
    createWebRtcSource(w).on('state', () => {});
    expect(() => new (w.RTCPeerConnection as typeof Plain)()).not.toThrow();
  });

  it('drops connections closed without any event, so later ones are still tracked', async () => {
    const { make } = setup();
    const first = Array.from({ length: 20 }, () => make());
    for (const p of first) p.connectionState = 'connected';
    expect(make().count()).toBe(0); // full of live connections
    (first[3] as FakePc).connectionState = 'closed'; // close() fires no event
    (first[4] as FakePc).connectionState = 'new';
    (first[4] as FakePc).iceConnectionState = 'closed';
    const late = make();
    expect(late.count()).toBe(3);
    expect((first[3] as FakePc).count()).toBe(0);
    expect((first[4] as FakePc).count()).toBe(0);
    expect((first[5] as FakePc).count()).toBe(3);
  });

  it('makes room for a new connection by dropping the oldest one that is not connected', () => {
    const { make } = setup();
    const all = Array.from({ length: 20 }, () => make());
    (all[0] as FakePc).connectionState = 'connected';
    (all[1] as FakePc).connectionState = 'connected';
    const fresh = make(); // full, nothing closed: the oldest idle one (index 2) goes
    expect(fresh.count()).toBe(3);
    expect((all[0] as FakePc).count()).toBe(3);
    expect((all[1] as FakePc).count()).toBe(3);
    expect((all[2] as FakePc).count()).toBe(0);
    expect((all[3] as FakePc).count()).toBe(3);
  });

  it('never displaces a call in progress: connected, disconnected or still connecting', () => {
    for (const state of ['connected', 'disconnected', 'connecting']) {
      const { make } = setup();
      for (const pc of Array.from({ length: 20 }, () => make())) pc.connectionState = state;
      expect(make().count()).toBe(0);
    }
    // the ICE state decides where connectionState is absent
    for (const ice of ['connected', 'completed', 'disconnected', 'checking']) {
      const { make } = setup();
      for (const pc of Array.from({ length: 20 }, () => make())) {
        pc.connectionState = undefined;
        pc.iceConnectionState = ice;
      }
      expect(make().count()).toBe(0);
    }
    // while failed, new and closed ones make room
    const { make } = setup();
    for (const pc of Array.from({ length: 20 }, () => make())) pc.connectionState = 'failed';
    expect(make().count()).toBe(3);
  });

  it('survives a removeEventListener that throws: closed entries are still dropped and sampling still works', async () => {
    class Hostile extends FakePc {
      override removeEventListener(): void {
        throw new Error('hostile');
      }
    }
    const w: Record<string, unknown> = { RTCPeerConnection: Hostile };
    const source = createWebRtcSource(w);
    const off = source.on('state', () => {});
    const make = () => new (w.RTCPeerConnection as typeof Hostile)();
    const closed = make();
    closed.connectionState = 'closed';
    const live = make();
    live.connectionState = 'connected';
    live.stats = reportOf({
      type: 'candidate-pair',
      state: 'succeeded',
      nominated: true,
      currentRoundTripTime: 0.01,
    });
    expect((await source.sample())?.rttMs).toBe(10);
    // the closed entry is gone: filling to the cap afterwards still tracks a 20th
    const rest = Array.from({ length: 18 }, () => make());
    expect(rest.length).toBe(18);
    expect(make().count()).toBe(3);
    expect(() => off()).not.toThrow();
  });

  it('does not evict when every tracked connection is connected', () => {
    const { make } = setup();
    for (const pc of Array.from({ length: 20 }, () => make())) pc.connectionState = 'connected';
    expect(make().count()).toBe(0);
  });

  it('prunes closed connections before sampling', async () => {
    const { make, source } = setup();
    const a = make();
    a.connectionState = 'closed';
    await source.sample();
    expect(a.count()).toBe(0);
  });

  it('tracks a connection once when our wrapper sits under another one across a reactivation', () => {
    const win: Record<string, unknown> = { RTCPeerConnection: FakePc };
    const source = createWebRtcSource(win);
    const states: unknown[] = [];
    const off1 = source.on('state', () => {});
    const P1 = win.RTCPeerConnection as typeof FakePc;
    // another library wraps on top of ours
    win.RTCPeerConnection = class Other extends P1 {};
    off1();
    const off2 = source.on('state', (s) => states.push(s));
    const pc = new (win.RTCPeerConnection as typeof FakePc)();
    expect(pc.count()).toBe(3);
    pc.connectionState = 'failed';
    pc.fire('connectionstatechange');
    expect(states).toHaveLength(1);
    off2();
    expect(pc.count()).toBe(0);
  });

  it('constructs but does not track through a constructor reference kept past deactivation', () => {
    const { win, offs } = setup();
    const Kept = win.RTCPeerConnection as typeof FakePc;
    for (const off of offs) off();
    expect(new Kept().count()).toBe(0);
  });

  it('reports a failure to attach listeners without breaking the application', () => {
    const onError = vi.fn();
    class Bad extends FakePc {
      override addEventListener(): void {
        throw new Error('nope');
      }
    }
    const w: Record<string, unknown> = { RTCPeerConnection: Bad };
    createWebRtcSource(w, onError).on('state', () => {});
    expect(() => new (w.RTCPeerConnection as typeof Bad)()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    const quiet: Record<string, unknown> = { RTCPeerConnection: Bad };
    createWebRtcSource(quiet).on('state', () => {});
    expect(() => new (quiet.RTCPeerConnection as typeof Bad)()).not.toThrow();
  });

  it('removes the listeners it did attach when attaching fails partway', () => {
    const attached = new Set<string>();
    class Partial extends FakePc {
      override addEventListener(type: string): void {
        if (type === 'icecandidateerror') throw new Error('late failure');
        attached.add(type);
      }
      override removeEventListener(type: string): void {
        attached.delete(type);
      }
    }
    const onError = vi.fn();
    const w: Record<string, unknown> = { RTCPeerConnection: Partial };
    createWebRtcSource(w, onError).on('state', () => {});
    expect(() => new (w.RTCPeerConnection as typeof Partial)()).not.toThrow();
    expect(attached.size).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    // a removeEventListener that also throws is swallowed, and the original failure is the one reported
    class Hostile extends Partial {
      override removeEventListener(): void {
        throw new Error('also hostile');
      }
    }
    const h: Record<string, unknown> = { RTCPeerConnection: Hostile };
    const onError2 = vi.fn();
    createWebRtcSource(h, onError2).on('state', () => {});
    expect(() => new (h.RTCPeerConnection as typeof Hostile)()).not.toThrow();
    expect(onError2).toHaveBeenCalledWith(expect.objectContaining({ message: 'late failure' }));
  });

  it('tracks a subclass whose addEventListener override needs its own fields, using the native EventTarget methods', () => {
    const store = new WeakMap<object, Map<string, Set<Listener>>>();
    const table = (o: object) => {
      let m = store.get(o);
      if (m === undefined) {
        m = new Map();
        store.set(o, m);
      }
      return m;
    };
    class FakeEventTarget {
      addEventListener(type: string, l: Listener) {
        const m = table(this);
        m.set(type, (m.get(type) ?? new Set()).add(l));
      }
      removeEventListener(type: string, l: Listener) {
        table(this).get(type)?.delete(l);
      }
    }
    class Base extends FakeEventTarget {
      connectionState = 'new';
      iceConnectionState = 'new';
    }
    const onError = vi.fn();
    const win: Record<string, unknown> = { RTCPeerConnection: Base, EventTarget: FakeEventTarget };
    const source = createWebRtcSource(win, onError);
    const states: unknown[] = [];
    const off = source.on('state', (s) => states.push(s));
    class AppSub extends (win.RTCPeerConnection as typeof Base) {
      readonly seen = new Set<string>();
      override addEventListener(type: string, l: Listener) {
        this.seen.add(type);
        super.addEventListener(type, l);
      }
      override removeEventListener(): void {
        throw new Error('an override that must not be used for our listeners');
      }
    }
    const pc = new AppSub();
    expect(onError).not.toHaveBeenCalled();
    pc.connectionState = 'failed';
    for (const l of table(pc).get('connectionstatechange') ?? []) l({});
    expect(states).toStrictEqual([{ kind: 'peer', state: 'failed' }]);
    // the app's own override never saw our listeners
    expect(pc.seen.size).toBe(0);
    off();
    expect(table(pc).get('connectionstatechange')?.size).toBe(0);
    pc.addEventListener('track', () => {});
    expect([...pc.seen]).toEqual(['track']); // the override still works for the application's own calls
  });

  it('falls back when reading the native methods throws, or when EventTarget disappears before a reactivation', () => {
    const onError = vi.fn();
    const hostileProto = {
      get addEventListener(): unknown {
        throw new Error('hostile getter');
      },
    };
    const win1: Record<string, unknown> = {
      RTCPeerConnection: FakePc,
      EventTarget: { prototype: hostileProto },
    };
    const s1 = createWebRtcSource(win1, onError);
    s1.on('state', () => {});
    expect(new (win1.RTCPeerConnection as typeof FakePc)().count()).toBe(3);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'hostile getter' }));
    // native methods from the first activation are not reused once the window lost its EventTarget
    let nativeCalls = 0;
    class ET {
      addEventListener() {
        nativeCalls++;
      }
      removeEventListener() {}
    }
    const win2: Record<string, unknown> = { RTCPeerConnection: FakePc, EventTarget: ET };
    const s2 = createWebRtcSource(win2);
    const off = s2.on('state', () => {});
    new (win2.RTCPeerConnection as typeof FakePc)();
    expect(nativeCalls).toBe(3);
    off();
    win2.EventTarget = undefined;
    s2.on('state', () => {});
    const pc = new (win2.RTCPeerConnection as typeof FakePc)();
    expect(nativeCalls).toBe(3);
    expect(pc.count()).toBe(3);
  });

  it("falls back to the connection's own methods when the window has no EventTarget", () => {
    const { make, offs } = setup(); // the shared fake window has no EventTarget
    expect(make().count()).toBe(3);
    for (const off of offs) off();
  });

  it('removes every listener on deactivation', () => {
    const { make, offs } = setup();
    const pc = make();
    expect(pc.count()).toBe(3);
    for (const off of offs) off();
    expect(pc.count()).toBe(0);
  });

  describe('sample', () => {
    const sampleReport = reportOf({
      type: 'candidate-pair',
      state: 'succeeded',
      nominated: true,
      currentRoundTripTime: 0.05,
      availableOutgoingBitrate: 1000,
    });

    it('reads stats only from connected connections, and takes the worst', async () => {
      const { make, source } = setup();
      const a = make();
      const b = make();
      const c = make();
      a.connectionState = 'connected';
      a.stats = sampleReport;
      b.connectionState = 'connected';
      b.stats = reportOf({
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        currentRoundTripTime: 0.2,
        availableOutgoingBitrate: 400,
      });
      c.connectionState = 'connecting';
      expect(await source.sample()).toStrictEqual({ rttMs: 200, outgoingBitrateBps: 400 });
      expect(c.getStatsCalls).toBe(0);
      expect(a.getStatsCalls).toBe(1);
    });

    it('falls back to the ICE state when connectionState is absent', async () => {
      const { make, source } = setup();
      const a = make();
      a.connectionState = undefined;
      a.iceConnectionState = 'completed';
      a.stats = sampleReport;
      expect((await source.sample())?.rttMs).toBe(50);
      a.iceConnectionState = 'checking';
      expect(await source.sample()).toBeUndefined();
    });

    it('samples at most five connections', async () => {
      const { make, source } = setup();
      const pcs = Array.from({ length: 8 }, () => make());
      for (const p of pcs) p.connectionState = 'connected';
      await source.sample();
      // the newest five: a long-lived idle connection must not hide the call being debugged
      expect(pcs.map((p) => p.getStatsCalls > 0)).toEqual([
        false,
        false,
        false,
        true,
        true,
        true,
        true,
        true,
      ]);
    });

    it('picks the newest five among the CONNECTED ones: newer connections still connecting do not hide an older call', async () => {
      const { make, source } = setup();
      const pcs = Array.from({ length: 8 }, () => make());
      (pcs[0] as FakePc).connectionState = 'connected'; // the old call
      for (const p of pcs.slice(1, 8)) p.connectionState = 'connecting'; // newer, not connected
      await source.sample();
      expect(pcs.map((p) => p.getStatsCalls > 0)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
      ]);
    });

    it('survives a rejecting, throwing or missing getStats', async () => {
      const { make, source } = setup();
      const a = make();
      a.connectionState = 'connected';
      a.getStats = () => Promise.reject(new Error('closed'));
      const b = make();
      b.connectionState = 'connected';
      b.getStats = () => {
        throw new Error('hostile');
      };
      const c = make();
      c.connectionState = 'connected';
      (c as unknown as { getStats: unknown }).getStats = undefined;
      expect(await source.sample()).toBeUndefined();
    });

    it('abandons a getStats that never settles, so the other connections still report', async () => {
      vi.useFakeTimers();
      try {
        const { make, source } = setup();
        const hung = make();
        hung.connectionState = 'connected';
        hung.getStats = () => new Promise(() => {});
        const ok = make();
        ok.connectionState = 'connected';
        ok.stats = sampleReport;
        const pending = source.sample();
        await vi.advanceTimersByTimeAsync(STATS_TIMEOUT_MS);
        expect(await pending).toStrictEqual({ rttMs: 50, outgoingBitrateBps: 1000 });
        expect(vi.getTimerCount()).toBe(0); // the timers of the settled reads were cleared
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears the read timeout once getStats settles', async () => {
      vi.useFakeTimers();
      try {
        const { make, source } = setup();
        const ok = make();
        ok.connectionState = 'connected';
        ok.stats = sampleReport;
        expect((await source.sample())?.rttMs).toBe(50);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('carries the loss counters between samples of one connection', async () => {
      const { make, source } = setup();
      const a = make();
      a.connectionState = 'connected';
      a.stats = reportOf({ type: 'inbound-rtp', id: 'i', packetsLost: 10, packetsReceived: 90 });
      expect((await source.sample())?.lossPct).toBe(10);
      a.stats = reportOf({ type: 'inbound-rtp', id: 'i', packetsLost: 10, packetsReceived: 190 });
      expect((await source.sample())?.lossPct).toBe(0);
    });
  });
});

describe('webRtcSourceFor', () => {
  it('is undefined without a window or a constructor, and when the read throws', () => {
    expect(webRtcSourceFor(undefined)).toBeUndefined();
    expect(webRtcSourceFor({})).toBeUndefined();
    const onError = vi.fn();
    const hostile = {
      get RTCPeerConnection(): unknown {
        throw new Error('blocked');
      },
    };
    expect(webRtcSourceFor(hostile, { onError })).toBeUndefined();
    expect(onError).toHaveBeenCalled();
  });

  it('uses a 3 s read timeout', () => {
    expect(STATS_TIMEOUT_MS).toBe(3000);
  });

  it('is shared through the carrier, and accepts a prefixed-only window', () => {
    const carrier = {};
    const win = { webkitRTCPeerConnection: FakePc };
    const a = webRtcSourceFor(win, { carrier });
    expect(a).toBeDefined();
    expect(webRtcSourceFor(win, { carrier })).toBe(a);
  });
});

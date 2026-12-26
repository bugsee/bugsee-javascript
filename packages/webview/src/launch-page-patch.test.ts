// #859, the backbone: a whole session under a page that has patched EVERY built-in it can reach before the SDK runs.
//
// The traps (full-page-traps.test-helper.ts) are installed BEFORE `launch()`; the session then runs launch, rows held while no native sink exists,
// the sink attaching, the flush that drains the held rows, a control message, a snapshot pull and `stop()`. No trap may ever be handed a nonce
// (the capture nonce stamps every row that leaves, so a row seen by the page IS a nonce seen by the page; the control nonce authenticates native).
//
// What a trap can see BEFORE a row is stamped (the app's own entry objects inside the core's arrays) is not what #859 is about: those carry no
// nonce, and the page is the author of that data anyway.

import { PinnedGlobalThis } from '@bugsee/util';
import { afterEach, describe, expect, it } from 'vitest';
import { installFullTraps } from './full-page-traps.test-helper';
import { type BugseeWebViewLaunchOptions, launchWithSeams } from './launch';

const CAPTURE_NONCE = 'CAPNONCE-9f2c71d0';
const CONTROL_NONCE = 'CTLNONCE-5be0a3c4';
const LATE_TOKEN = 'LATETOKEN-77d1e0ab';

const clients: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
});

/** The pending ring and the per-global bridge slot that holds it keep the stamped rows in closures a structural scan cannot see: recognised by shape. */
const isHeldRowsHolder = (value: object): boolean =>
  ('take' in value && 'countUpTo' in value && 'beginSession' in value) || // the ring
  ('ring' in value && 'installed' in value && 'auth' in value); // the bridge slot

interface Session {
  /** Every row native received, newline-terminated (a string, never an array: the sink is the test's native side and runs under the traps). */
  posted: string;
  /** What native PULLED with `drain(controlNonce)` while no sink existed (native-nonce runs only): the held rows, stamped. */
  drained: string;
  rows: number;
  leaks: number;
  where: string;
  calls: number;
}

/** One full session; `patched` installs the traps around everything that is the SDK's work. */
interface Variant {
  /** Native minted a control nonce (else the SDK mints and publishes its own token on `hello`, and the control channel starts open). */
  controlNonce: boolean;
  /** The host passed an `onError` (then `withGuardedOnError` COPIES the options). */
  onError: boolean;
  /** Native passed the one-time late-port token (and the page's `addEventListener` throws, so the listener's error path runs). */
  latePort?: boolean;
  /** With `latePort`: the page's listener accepts, and native's doorbell message (token + port) is delivered, so the late-port state is adopted. */
  adopt?: boolean;
  /** Launch on the REAL global with no `global`/`carrier` seam: the default global is what the SDK picks itself (the production path). */
  realGlobal?: boolean;
}

function runSession(patched: boolean, transport: 'android' | 'webkit', variant: Variant): Session {
  const received = { text: '', rows: 0 };
  const sink = (raw: string): void => {
    received.text += `${raw}\n`;
    received.rows += 1;
  };
  // Prepared BEFORE the traps: building them is the test's own work, not the SDK's.
  const tok = variant.controlNonce ? { tok: CONTROL_NONCE } : {};
  const flushControl = JSON.stringify({ b: 1, k: 'control', ...tok, command: 'flush' });
  const configControl = JSON.stringify({
    b: 1,
    k: 'control',
    ...tok,
    config: { reportTrigger: true },
  });
  const global = (variant.realGlobal === true ? PinnedGlobalThis : {}) as Record<string, unknown>;
  let lateHandler: ((event: unknown) => void) | undefined;
  if (variant.latePort === true) {
    global.addEventListener =
      variant.adopt === true
        ? (_type: string, listener: (event: unknown) => void): void => {
            lateHandler = listener;
          }
        : (): void => {
            throw new Error('the page refuses listeners'); // the late-port listener reports this through its `onError` path
          };
  }
  // The page-facing `launch()` hands `launchWithSeams` a NULL-PROTOTYPE bag (launch.ts: `safe`); the test seams (`global`, `scheduler`, `carrier`) are
  // not options a page may pass, so the bag is built here, the same shape, before any trap exists.
  const carrier = {};
  const makeOptions = (): BugseeWebViewLaunchOptions & { global: object } =>
    Object.assign(Object.create(null), {
      ...(variant.realGlobal === true ? {} : { global, carrier }),
      scheduler: { setInterval: () => 0 as never, clearInterval: () => {} },
      captureNetwork: false,
      captureNonce: CAPTURE_NONCE,
      ...(variant.controlNonce ? { controlNonce: CONTROL_NONCE } : {}),
      ...(variant.onError ? { onError: (): void => {} } : {}),
      ...(variant.latePort === true ? { latePortToken: LATE_TOKEN } : {}),
      transport,
    }) as BugseeWebViewLaunchOptions & { global: object };
  const attach = (): void => {
    if (transport === 'android') global.BugseeBridge = { post: sink };
    else global.webkit = { messageHandlers: { BugseeBridge: { postMessage: sink } } };
  };
  const options = makeOptions();
  const relaunchOptions = makeOptions(); // built before the traps too
  const traps = patched
    ? installFullTraps(
        variant.controlNonce
          ? [CAPTURE_NONCE, CONTROL_NONCE, LATE_TOKEN]
          : [CAPTURE_NONCE, LATE_TOKEN],
        isHeldRowsHolder,
      )
    : undefined;
  let drained = '';
  let client: ReturnType<typeof launchWithSeams> | undefined;
  let relaunched: ReturnType<typeof launchWithSeams> | undefined;
  try {
    // A JS-minted control token needs a sink to exist at launch (it is published on `hello`); native-minted runs launch with no sink, so rows are HELD first.
    if (!variant.controlNonce) attach();
    client = launchWithSeams('tok', options);
    if (lateHandler !== undefined) {
      // native's handshake: the one-time token, from the native side (no origin, no source), carrying the doorbell port
      lateHandler({
        data: LATE_TOKEN,
        origin: '',
        source: null,
        ports: [{ postMessage: (): void => {} }],
        stopImmediatePropagation: (): void => {},
      });
    }
    client.event('held-1'); // (no native sink yet in the native-nonce runs: held in the ring)
    client.event('held-2');
    console.log('held-console');
    if (variant.controlNonce) {
      const api = global.__bugsee_bridge as { drain(secret?: string, max?: number): string | null };
      drained = `${api.drain('a page guess', 4000)}|${api.drain(CONTROL_NONCE, 4000)}`; // the page's wrong guess answers null; native's pull takes the held rows
      client.event('held-after-drain'); // held again, taken by the flush once the sink exists
      attach();
    }
    client.event('after-attach'); // the first post after the sink exists flushes the ring
    const bridge = global.__bugsee_bridge as { control(raw: string): void; snapshot(): string };
    bridge.control(flushControl);
    bridge.control(configControl);
    bridge.snapshot();
    traps?.probeStatics('after the control and snapshot calls');
    // A relaunch on the same global reads the per-global bridge slot and the launched-client map again (the paths the WeakMap pins protect).
    relaunched = launchWithSeams('tok', relaunchOptions);
    relaunched.event('second-launch');
    void client.stop();
    void relaunched.stop();
  } finally {
    traps?.restore();
    if (variant.realGlobal === true) {
      // the session lived on the real global: leave it as found
      for (const key of ['BugseeBridge', 'webkit', '__bugsee_bridge', '__BUGSEE__'])
        Reflect.deleteProperty(global, key); // (the slot's own entry is non-configurable by design: it stays, which is why this runs once)
    }
  }
  if (client !== undefined) clients.push(client);
  if (relaunched !== undefined) clients.push(relaunched);
  return {
    posted: received.text,
    drained,
    rows: received.rows,
    leaks: traps?.leaks() ?? 0,
    where: traps?.where() ?? '',
    calls: traps?.calls() ?? 0,
  };
}

describe('a whole WebView session under a page that patched every built-in (#859)', () => {
  const transports = ['android', 'webkit'] as const;
  const variants: Variant[] = [
    { controlNonce: true, onError: true }, // what native passes
    { controlNonce: false, onError: true }, // a host that mints no control nonce: the JS token is published on hello
    { controlNonce: true, onError: false }, // no host onError: the options are not copied
    { controlNonce: false, onError: false },
    { controlNonce: true, onError: false, latePort: true }, // the late transport's listener, with no host onError
    { controlNonce: true, onError: false, latePort: true, adopt: true }, // ... and a handshake that is ADOPTED (state.port is written, the doorbell is rung)
    { controlNonce: false, onError: true, latePort: true, adopt: true },
  ];
  for (const transport of transports) {
    for (const variant of variants) {
      it(`${transport}, controlNonce ${variant.controlNonce}, onError ${variant.onError}, latePort ${variant.latePort === true}, adopt ${variant.adopt === true}: no trap is ever handed a nonce or a secret, and the session is the one an unpatched page gets`, () => {
        const plain = runSession(false, transport, variant);
        expect(plain.rows).toBeGreaterThan(3); // hello + the held rows + the later ones + bye: the scenario really moves rows
        expect(plain.posted).toContain(`"n":"${CAPTURE_NONCE}"`);
        if (!variant.controlNonce) expect(plain.posted).toContain('"tok":"'); // the JS-minted token really is published on hello
        if (variant.controlNonce) {
          expect(plain.drained.startsWith('null|{"m":[')).toBe(true); // wrong secret: null, nothing removed; right secret: the held rows
          expect(plain.drained).toContain(CAPTURE_NONCE);
        }
        const patched = runSession(true, transport, variant);
        if (variant.controlNonce) {
          expect(patched.drained.startsWith('null|{"m":[')).toBe(true);
          expect(patched.drained).toContain(CAPTURE_NONCE);
        }
        expect(patched.calls).toBeGreaterThan(1000); // the traps were live all along
        expect(patched.where).toBe('');
        expect(patched.leaks).toBe(0);
        expect(patched.rows).toBe(plain.rows);
      });
    }
  }

  it('the production path: no `global`/`carrier` seam, so the default global is picked by the SDK, through the binding pinned at load (globalThis re-pointed after load)', () => {
    // The realm's one bridge slot lives on the real global and cannot be removed, so this session runs once and patched only.
    const patched = runSession(true, 'android', {
      controlNonce: true,
      onError: true,
      realGlobal: true,
    });
    expect(patched.rows).toBeGreaterThan(3);
    expect(patched.where).toBe('');
    expect(patched.leaks).toBe(0);
  });

  it('control: the traps do see a nonce through a plain array, an index write, a bound sink, an Object.prototype getter and a WeakMap', () => {
    const row = `{"n":"${CAPTURE_NONCE}","b":2}`;
    const check = (use: () => void): number => {
      const traps = installFullTraps([CAPTURE_NONCE], (v) => 'marker-ring' in v);
      try {
        use();
      } finally {
        traps.restore();
      }
      return traps.leaks();
    };
    expect(check(() => void [].concat(row as never))).toBeGreaterThan(0); // a method
    expect(
      check(() => {
        const held: string[] = [];
        held[held.length] = row; // an index write past the end
      }),
    ).toBeGreaterThan(0);
    expect(
      check(() => {
        const bound = ((raw: string): void => void raw).bind(undefined); // a sink bound through the live `bind`
        bound(row);
      }),
    ).toBeGreaterThan(0);
    expect(
      check(() => {
        const bag: Record<string, unknown> = { nonce: row };
        void bag.onError; // a name the bag lacks: looked up on Object.prototype
      }),
    ).toBeGreaterThan(0);
    expect(
      check(() => {
        const map = new WeakMap<object, unknown>();
        map.set({}, { 'marker-ring': true }); // an object recognised as secret, handed to a live WeakMap method
      }),
    ).toBeGreaterThan(0);
  });
});

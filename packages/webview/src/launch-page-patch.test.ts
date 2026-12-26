// #859, the backbone: a whole session under a page that has patched EVERY built-in it can reach before the SDK runs.
//
// The traps (full-page-traps.test-helper.ts) are installed BEFORE `launch()`; the session then runs launch, rows held while no native sink exists,
// the sink attaching, the flush that drains the held rows, a control message, a snapshot pull and `stop()`. No trap may ever be handed a nonce
// (the capture nonce stamps every row that leaves, so a row seen by the page IS a nonce seen by the page; the control nonce authenticates native).
//
// What a trap can see BEFORE a row is stamped (the app's own entry objects inside the core's arrays) is not what #859 is about: those carry no
// nonce, and the page is the author of that data anyway.
import { afterEach, describe, expect, it } from 'vitest';
import { installFullTraps } from './full-page-traps.test-helper';
import { type BugseeWebViewLaunchOptions, launchWithSeams } from './launch';

const CAPTURE_NONCE = 'CAPNONCE-9f2c71d0';
const CONTROL_NONCE = 'CTLNONCE-5be0a3c4';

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
  rows: number;
  leaks: number;
  where: string;
  calls: number;
}

/** One full session; `patched` installs the traps around everything that is the SDK's work. */
function runSession(patched: boolean, transport: 'android' | 'webkit'): Session {
  const received = { text: '', rows: 0 };
  const sink = (raw: string): void => {
    received.text += `${raw}\n`;
    received.rows += 1;
  };
  // Prepared BEFORE the traps: building them is the test's own work, not the SDK's.
  const flushControl = JSON.stringify({ b: 1, k: 'control', tok: CONTROL_NONCE, command: 'flush' });
  const configControl = JSON.stringify({
    b: 1,
    k: 'control',
    tok: CONTROL_NONCE,
    config: { reportTrigger: true },
  });
  const global: Record<string, unknown> = {};
  // The page-facing `launch()` hands `launchWithSeams` a NULL-PROTOTYPE bag (launch.ts: `safe`); the test seams (`global`, `scheduler`, `carrier`) are
  // not options a page may pass, so the bag is built here, the same shape, before any trap exists.
  const carrier = {};
  const makeOptions = (): BugseeWebViewLaunchOptions & { global: object } =>
    Object.assign(Object.create(null), {
      global,
      scheduler: { setInterval: () => 0 as never, clearInterval: () => {} },
      captureNetwork: false,
      carrier,
      captureNonce: CAPTURE_NONCE,
      controlNonce: CONTROL_NONCE,
      onError: (): void => {}, // native always passes one: `withGuardedOnError` then COPIES the options
      transport,
    }) as BugseeWebViewLaunchOptions & { global: object };
  const options = makeOptions();
  const relaunchOptions = makeOptions(); // built before the traps too
  const traps = patched
    ? installFullTraps([CAPTURE_NONCE, CONTROL_NONCE], isHeldRowsHolder)
    : undefined;
  let client: ReturnType<typeof launchWithSeams> | undefined;
  let relaunched: ReturnType<typeof launchWithSeams> | undefined;
  try {
    client = launchWithSeams('tok', options);
    client.event('held-1'); // no native sink yet: held in the ring
    client.event('held-2');
    console.log('held-console');
    if (transport === 'android') global.BugseeBridge = { post: sink };
    else global.webkit = { messageHandlers: { BugseeBridge: { postMessage: sink } } };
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
  }
  if (client !== undefined) clients.push(client);
  if (relaunched !== undefined) clients.push(relaunched);
  return {
    posted: received.text,
    rows: received.rows,
    leaks: traps?.leaks() ?? 0,
    where: traps?.where() ?? '',
    calls: traps?.calls() ?? 0,
  };
}

describe('a whole WebView session under a page that patched every built-in (#859)', () => {
  const transports = ['android', 'webkit'] as const;
  for (const transport of transports) {
    it(`${transport}: no trap is ever handed a nonce, and the session is the one an unpatched page gets`, () => {
      const plain = runSession(false, transport);
      expect(plain.rows).toBeGreaterThan(3); // hello + the held rows + the later ones + bye: the scenario really moves rows
      expect(plain.posted).toContain(`"n":"${CAPTURE_NONCE}"`);
      const patched = runSession(true, transport);
      expect(patched.calls).toBeGreaterThan(1000); // the traps were live all along
      expect(patched.where).toBe('');
      expect(patched.leaks).toBe(0);
      expect(patched.rows).toBe(plain.rows);
    });
  }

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

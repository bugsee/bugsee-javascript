import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Behavioural tests for scripts/ci-install-playwright.sh (#306): the CI install must survive an apt/dpkg lock that is
// held by (a) a pre-existing process or (b) the orphaned apt-get that killing a stalled attempt leaves behind.
// The script's `fuser` lock probe is Linux (psmisc) behaviour, which is the only place CI runs it.
const SCRIPT = fileURLToPath(new URL('../../../scripts/ci-install-playwright.sh', import.meta.url));
const hasFuser = process.platform === 'linux' && spawnSync('fuser', ['-V']).error === undefined;

let dir: string;
let lock: string;
const spawned: number[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pw-install-'));
  lock = join(dir, 'lock');
  writeFileSync(lock, '');
  // a process whose name is apt-get, like the real orphan. A symlink to `node` (not to `sleep`: on Ubuntu 26.04 sleep is a
  // multi-call uutils binary that refuses an unknown argv[0] and would exit at once, holding nothing)
  symlinkSync(process.execPath, join(dir, 'apt-get'));
});
afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL'); // the whole group: holders may have children
    } catch {
      /* already gone */
    }
  }
  // a test that left an install attempt behind (a failed kill, a mutated watchdog) must not leak it: every attempt is a
  // script under this test's own temp dir
  spawnSync('pkill', ['-9', '-f', dir]);
  rmSync(dir, { recursive: true, force: true });
});

/** A process that holds `lock` open for `seconds`, like a running apt-get. */
const holdLock = (seconds: number): number => {
  const child = spawn('bash', ['-c', `exec 9>>"${lock}"; sleep ${seconds}`], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  spawned.push(child.pid as number);
  // spawn is asynchronous: do not return until the lock is genuinely held, or the test races the holder
  const deadline = Date.now() + 5000;
  while (spawnSync('fuser', [lock]).status !== 0) {
    if (Date.now() > deadline) throw new Error('lock holder never started');
    spawnSync('sleep', ['0.05']);
  }
  return child.pid as number;
};

const install = (body: string, env: Record<string, string> = {}) => {
  const cmd = join(dir, 'install.sh');
  writeFileSync(cmd, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(cmd, 0o755);
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SUDO: '',
      LOCK_FILES: lock,
      INSTALL_CMD: cmd,
      STALL_TIMEOUT: '2',
      WATCH_POLL: '1',
      KILL_GRACE: '1',
      PROGRESS_CMD: 'echo 1', // a constant: the attempt never makes progress, so it is killed after STALL_TIMEOUT
      LOCK_WAIT: '20',
      BACKOFF: '0',
      POLL: '1',
      CONFIGURE_CMD: 'true', // never run a real `dpkg --configure -a` from a test
      ...env,
    },
  });
};

// An "install" that, like apt, fails when the lock is taken.
const failIfLocked = (): string =>
  `if fuser "${lock}" >/dev/null 2>&1; then echo locked; exit 100; fi; echo installed`;

describe.skipIf(!hasFuser)('scripts/ci-install-playwright.sh', () => {
  it('succeeds immediately when nothing holds the lock', () => {
    const r = install(failIfLocked());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('installed');
    expect(r.stdout).not.toContain('failed');
  });

  it('waits for a pre-existing lock holder to finish instead of failing', () => {
    holdLock(3);
    const r = install(failIfLocked());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('waiting for apt/dpkg locks');
    expect(r.stdout).toContain('installed');
    expect(r.stdout).not.toContain('failed (attempt');
  });

  it('never kills a pre-existing holder, and fails once the lock wait is exhausted', () => {
    const pid = holdLock(60);
    const r = install(failIfLocked(), { LOCK_WAIT: '1', MAX_ATTEMPTS: '2' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('still held after 1s');
    expect(r.stdout).not.toContain('terminating orphaned');
    // a killed child lingers as a zombie, which `kill(pid, 0)` still accepts: read the real state
    expect(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0]).not.toBe('Z');
    expect(() => process.kill(pid, 0)).not.toThrow();
  });

  it('does not kill a process spawned by a pre-existing holder after the script started', () => {
    // like unattended-upgrades starting a dpkg: a NEW pid, but a descendant of a baseline holder
    const child = spawn(
      'bash',
      [
        '-c',
        `exec 9>>"${lock}"; (sleep 1; ${join(dir, 'apt-get')} -e "setTimeout(()=>{},60000)") & wait`,
      ],
      { stdio: 'ignore', detached: true },
    );
    child.unref();
    spawned.push(child.pid as number);
    while (spawnSync('fuser', [lock]).status !== 0) spawnSync('sleep', ['0.05']);
    const r = install(failIfLocked(), { LOCK_WAIT: '3', MAX_ATTEMPTS: '2' });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('terminating orphaned');
  });

  it('does not kill an apt-named lock holder that started before the script', () => {
    // started before the script but takes the lock only afterwards: not in the baseline, apt-like name, yet not ours
    const child = spawn(
      'bash',
      [
        '-c',
        `sleep 6; exec 9>>"${lock}"; exec "${join(dir, 'apt-get')}" -e "setTimeout(()=>{},8000)"`,
      ],
      { stdio: 'ignore', detached: true },
    );
    child.unref();
    spawned.push(child.pid as number);
    spawnSync('sleep', ['4']);
    const r = install(`sleep 4\n${failIfLocked()}`, {
      STALL_TIMEOUT: '10',
      LOCK_WAIT: '1',
      MAX_ATTEMPTS: '2',
    });
    expect(r.stdout).toContain('failed (attempt 1)'); // the holder really blocked the install
    expect(r.stdout).not.toContain('terminating orphaned');
  });

  it('does not kill a non-apt lock holder that appeared after the script started', () => {
    // new pid, not a baseline descendant, young: only the process-name filter protects it
    const r = install(
      `setsid bash -c 'exec 9>>"${lock}"; exec sleep 8' >/dev/null 2>&1 &\nsleep 1\n${failIfLocked()}`,
      { LOCK_WAIT: '1', MAX_ATTEMPTS: '2' },
    );
    expect(r.stdout).toContain('failed (attempt 1)');
    expect(r.stdout).not.toContain('terminating orphaned');
  });

  it('terminates the apt-get orphaned when a stalled attempt is killed, then retries successfully', () => {
    const marker = join(dir, 'first-attempt-done');
    const r = install(`
if [ ! -e "${marker}" ]; then
  : > "${marker}"
  # like sudo apt-get: outlives the wrapper that the stall watchdog kills, and keeps the lock
  setsid bash -c 'exec 9>>"${lock}"; exec "${join(dir, 'apt-get')}" -e "setTimeout(()=>{},60000)"' &
  sleep 30
fi
${failIfLocked()}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('failed (attempt 1)');
    expect(r.stdout).toContain('terminating orphaned lock holder');
    expect(r.stdout).toContain('installed');
  });

  it('gives up after MAX_ATTEMPTS when the install keeps failing', () => {
    const r = install('exit 1', { MAX_ATTEMPTS: '2' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('failed (attempt 1)');
    expect(r.stdout).toContain('failed (attempt 2)');
    expect(r.stdout).not.toContain('attempt 3');
  });
});

// #605: an attempt is killed only when it makes NO PROGRESS for STALL_TIMEOUT seconds, never for taking long: a slow mirror
// (~100 kB/s, 140 MB) made every wall-clock cap kill a healthy download. PROGRESS_CMD is the progress source; here a fake one
// (a counter file the "install" appends to), so the watchdog runs on any OS. `fuser` is stubbed so no real lock is involved.
describe('scripts/ci-install-playwright.sh stall watchdog', () => {
  const watch = (body: string, env: Record<string, string> = {}) => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'fuser'), '#!/usr/bin/env bash\nexit 1\n');
    chmodSync(join(bin, 'fuser'), 0o755);
    const progress = join(dir, 'progress');
    writeFileSync(progress, '');
    const cmd = join(dir, 'install.sh');
    writeFileSync(cmd, `#!/usr/bin/env bash\nPROGRESS="${progress}"\n${body}\n`);
    chmodSync(cmd, 0o755);
    const t0 = Date.now();
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      // a watchdog that fails to kill would block spawnSync (and the vitest worker) for good: fail the test instead
      timeout: 45_000,
      killSignal: 'SIGKILL',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        SUDO: '',
        LOCK_FILES: lock,
        INSTALL_CMD: cmd,
        PROGRESS_CMD: `wc -c ${progress}`,
        STALL_TIMEOUT: '3',
        WATCH_POLL: '1',
        KILL_GRACE: '1',
        BACKOFF: '0',
        CONFIGURE_CMD: 'true',
        MAX_ATTEMPTS: '2',
        ...env,
      },
    });
    expect(r.error, 'the watchdog hung').toBeUndefined();
    return { ...r, seconds: (Date.now() - t0) / 1000 };
  };

  it('does not kill an attempt that keeps making progress, however long it takes', () => {
    // 8 s total, well past the 3 s stall window, but the progress source grows every second
    const r = watch(
      'for i in 1 2 3 4 5 6 7 8; do echo x >> "$PROGRESS"; sleep 1; done; echo finished',
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('finished');
    expect(r.stdout).not.toContain('no install progress');
    expect(r.stdout).not.toContain('failed (attempt');
    expect(r.seconds).toBeGreaterThan(7); // a hard floor: 8 x `sleep 1` cannot finish sooner
  });

  it('kills a stalled attempt after STALL_TIMEOUT and retries it', () => {
    const marker = join(dir, 'first');
    const r = watch(`
if [ ! -e "${marker}" ]; then : > "${marker}"; echo started-and-stalled; sleep 60; fi
echo second-attempt-ok`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('no install progress for 3s: killing the attempt');
    expect(r.stdout).toContain('failed (attempt 1)');
    expect(r.stdout).toContain('second-attempt-ok');
    // killed at ~3-5 s (+1 s grace), not after the 60 s sleep; the bound is loose for a loaded runner
    expect(r.seconds).toBeLessThan(30);
  });

  it('counts the stall from the LAST progress, not from the start', () => {
    // Timeline (STALL_TIMEOUT=6, WATCH_POLL=1, KILL_GRACE=1). The attempt writes progress at t=0,1,...,7 s (the 8th `echo` is
    // at ~7 s, NOT 8 s: the trailing `sleep 1` comes after it), then stalls. The watchdog compares integer `$SECONDS`, so the
    // stall is declared once the floor difference reaches 6, i.e. >5 s of real time after the last probe that saw growth
    // (a probe at or after t=7). TERM is therefore sent at >= ~12 s, and the 1 s KILL_GRACE sleep precedes the exit: the
    // correct run takes >= ~13 s (and ~7 + 6 + 1 poll + 1 grace = ~15 s unloaded).
    // The bug this guards (a stall counted from the START / no reset on progress) is only declared at the first probe that sees
    // NO growth, i.e. just after the last write (~8 s) + 1 s grace = ~9-10 s. The two differ by ~STALL_TIMEOUT-1 s, so the
    // window is 6 s (not 3): the correct run is always >13 s (every term is a guaranteed minimum, so load only adds time and
    // cannot fail the bound), the buggy run is ~9-10 s unloaded (load can only push it up, never make a correct run fail).
    const r = watch('for i in 1 2 3 4 5 6 7 8; do echo x >> "$PROGRESS"; sleep 1; done; sleep 60', {
      MAX_ATTEMPTS: '1',
      STALL_TIMEOUT: '6',
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('no install progress for 6s');
    expect(r.seconds).toBeGreaterThan(11);
    expect(r.seconds).toBeLessThan(30); // generous for a loaded runner; a watchdog that never kills runs past the 30 s test timeout / 45 s spawn timeout
  });

  it('kills the whole process group of a stalled attempt, not just the wrapper', () => {
    const pidFile = join(dir, 'child-pid');
    watch(`sleep 60 >/dev/null 2>&1 & echo $! > "${pidFile}"; wait`, { MAX_ATTEMPTS: '1' });
    const child = Number(readFileSync(pidFile, 'utf8').trim());
    spawnSync('sleep', ['0.5']);
    expect(() => process.kill(child, 0)).toThrow(); // gone: the group was killed
  });

  it('sends TERM to the whole group first: a descendant (not just the wrapper) gets to shut down cleanly', () => {
    const marker = join(dir, 'descendant-got-term');
    // the wrapper only waits; the descendant traps TERM, records it and exits
    watch(
      `bash -c 'trap "echo got > \\"${marker}\\"; exit 0" TERM; while true; do sleep 1; done' >/dev/null 2>&1 & wait`,
      { MAX_ATTEMPTS: '1', KILL_GRACE: '2' },
    );
    expect(readFileSync(marker, 'utf8').trim()).toBe('got');
  });

  it('escalates to KILL for a DESCENDANT that ignores TERM too (the KILL goes to the whole group)', () => {
    const pidFile = join(dir, 'stubborn-pid');
    // the wrapper dies on TERM, its child ignores it: only a group-wide KILL reaches the child
    watch(
      `bash -c 'trap "" TERM; echo $$ > "${pidFile}"; while true; do sleep 1; done' >/dev/null 2>&1 & wait`,
      {
        MAX_ATTEMPTS: '1',
      },
    );
    const child = Number(readFileSync(pidFile, 'utf8').trim());
    spawnSync('sleep', ['0.5']);
    expect(() => process.kill(child, 0)).toThrow();
  });

  it('escalates to KILL when the stalled attempt ignores TERM', () => {
    const r = watch('trap "" TERM; while true; do sleep 1; done', { MAX_ATTEMPTS: '1' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('no install progress');
    expect(r.seconds).toBeLessThan(30); // without the KILL the loop above never ends and the spawn would time out
  });

  it('returns the install failure status without waiting for a stall when the install exits non-zero', () => {
    const r = watch('exit 1', { MAX_ATTEMPTS: '2', STALL_TIMEOUT: '60' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('failed (attempt 2)');
    expect(r.stdout).not.toContain('no install progress');
    expect(r.seconds).toBeLessThan(30); // two instant failures, BACKOFF=0: a stall wait (60 s) would blow this
  });

  // three "paths" like the real du output, one of which grows while the others stay put: progress on ANY line counts
  // (apt's archives first, then lists/dpkg, then the browser cache: each phase grows a different line)
  for (const growing of [0, 1, 2]) {
    it(`sums every line of PROGRESS_CMD: growth on line ${growing + 1} of 3 is progress`, () => {
      const du = join(dir, 'fake-du.sh');
      const lines = ['echo "100 a"', 'echo "200 b"', 'echo "300 c"'];
      lines[growing] = `wc -c < "${join(dir, 'progress')}"`;
      writeFileSync(du, `#!/usr/bin/env bash\n${lines.join('\n')}\n`);
      chmodSync(du, 0o755);
      const r = watch(
        'for i in 1 2 3 4 5; do echo x >> "$PROGRESS"; sleep 1; done; echo finished',
        {
          PROGRESS_CMD: du,
        },
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('finished');
      expect(r.stdout).not.toContain('no install progress');
    });
  }

  it('sends TERM first and lets the attempt exit cleanly during the grace period, before any KILL', () => {
    const marker = join(dir, 'got-term');
    const r = watch(
      `trap 'echo cleaned-up > "${marker}"; exit 0' TERM; while true; do sleep 1; done`,
      { MAX_ATTEMPTS: '1', KILL_GRACE: '5' },
    );
    expect(r.stdout).toContain('no install progress');
    expect(readFileSync(marker, 'utf8').trim()).toBe('cleaned-up'); // TERM reached the attempt (a KILL-only watchdog never runs the trap)
    expect(r.status).toBe(1); // a killed attempt is a failed attempt even if it exited 0 on TERM
    // floor: >2 s of stall detection + the full 5 s grace sleep = >7 s, so > 5 holds regardless of jitter
    expect(r.seconds).toBeGreaterThan(5); // the grace period was waited out before the final KILL
  });

  it('measures progress as the sum of PROGRESS_CMD output, and a failing PROGRESS_CMD counts as no progress', () => {
    const r = watch('sleep 60', { PROGRESS_CMD: 'false', MAX_ATTEMPTS: '1' });
    expect(r.stdout).toContain('no install progress');
    // the DEFAULT command (not any other mention in the script) must watch every phase's output
    const defaults = /^PROGRESS_CMD=.*$/m.exec(readFileSync(SCRIPT, 'utf8'))?.[0] ?? '';
    expect(defaults).toContain('$SUDO du'); // apt's partial/ download dir is root-only: unprivileged du cannot see it
    for (const watched of [
      '/var/cache/apt/archives',
      '/var/lib/apt/lists',
      '/var/lib/dpkg',
      '.cache/ms-playwright',
      'playwright-download-',
      '${TMPDIR:-/tmp}', // Playwright downloads into os.tmpdir(), which honours $TMPDIR
    ])
      expect(defaults, `${watched} must be watched`).toContain(watched);
  });
});

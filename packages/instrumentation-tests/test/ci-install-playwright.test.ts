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
// held by (a) a pre-existing process or (b) the orphaned apt-get that our own per-attempt timeout leaves behind.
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
      ATTEMPT_TIMEOUT: '2',
      ATTEMPT_TIMEOUT_STEP: '0',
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
      ATTEMPT_TIMEOUT: '10',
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

  it('terminates the apt-get orphaned by its own attempt timeout, then retries successfully', () => {
    const marker = join(dir, 'first-attempt-done');
    const r = install(`
if [ ! -e "${marker}" ]; then
  : > "${marker}"
  # like sudo apt-get: outlives the wrapper that the attempt timeout kills, and keeps the lock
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

// #605: apt downloads persist between attempts, so a slow mirror needs a LONGER window each time, not the same one.
// No real lock or timeout is involved, so these run anywhere: stand-ins for `fuser` (no holders) and `timeout` (records
// the budget it is handed, then runs the command like the real one).
describe('scripts/ci-install-playwright.sh per-attempt budget', () => {
  const budgets = (env: Record<string, string>): string[] => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'fuser'), '#!/usr/bin/env bash\nexit 1\n');
    writeFileSync(
      join(bin, 'timeout'),
      `#!/usr/bin/env bash\necho "budget=$3" >> "${join(dir, 'budgets')}"\nshift 3\nexec "$@"\n`,
    );
    chmodSync(join(bin, 'fuser'), 0o755);
    chmodSync(join(bin, 'timeout'), 0o755);
    const cmd = join(dir, 'fail.sh');
    writeFileSync(cmd, '#!/usr/bin/env bash\nexit 1\n');
    chmodSync(cmd, 0o755);
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ATTEMPT_TIMEOUT: '',
        ATTEMPT_TIMEOUT_STEP: '',
        MAX_ATTEMPTS: '',
        PATH: `${bin}:${process.env.PATH}`,
        SUDO: '',
        LOCK_FILES: lock,
        INSTALL_CMD: cmd,
        CONFIGURE_CMD: 'true',
        BACKOFF: '0',
        ...env,
      },
    });
    expect(r.status).toBe(1);
    return readFileSync(join(dir, 'budgets'), 'utf8').trim().split('\n');
  };

  it('grows by ATTEMPT_TIMEOUT_STEP each attempt', () => {
    expect(
      budgets({ ATTEMPT_TIMEOUT: '240', ATTEMPT_TIMEOUT_STEP: '180', MAX_ATTEMPTS: '3' }),
    ).toEqual(['budget=240', 'budget=420', 'budget=600']);
  });

  it('defaults to a growing budget (240/390/540)', () => {
    expect(budgets({})).toEqual(['budget=240', 'budget=390', 'budget=540']);
  });

  it('stays constant when the step is 0', () => {
    expect(budgets({ ATTEMPT_TIMEOUT: '7', ATTEMPT_TIMEOUT_STEP: '0', MAX_ATTEMPTS: '2' })).toEqual(
      ['budget=7', 'budget=7'],
    );
  });
});

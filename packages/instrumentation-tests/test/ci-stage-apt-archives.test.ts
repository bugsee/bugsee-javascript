import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Behavioural tests for scripts/ci-stage-apt-archives.sh (#605): the Stage step of the Playwright cache must copy the
// downloaded .debs into the user-writable cache directory and only report `worthwhile=true` (which gates the ~1 GB partial
// cache save after a failed install) when this run added enough NEW .debs. It runs under `bash -e -o pipefail` in CI.
const SCRIPT = fileURLToPath(new URL('../../../scripts/ci-stage-apt-archives.sh', import.meta.url));

let dir: string;
let archives: string;
let cache: string;
let out: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pw-stage-'));
  archives = join(dir, 'archives');
  cache = join(dir, 'cache', 'bugsee-apt-archives'); // does not exist yet: a cold cache
  out = join(dir, 'github-output');
  mkdirSync(archives);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const debs = (where: string, names: string[]) => {
  mkdirSync(where, { recursive: true });
  for (const n of names) writeFileSync(join(where, `${n}.deb`), n);
};
const run = (env: Record<string, string> = {}) =>
  spawnSync('bash', ['-e', '-o', 'pipefail', SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ARCHIVES_DIR: archives,
      CACHE_DIR: cache,
      GITHUB_OUTPUT: out,
      SUDO: '',
      AUTOCLEAN_CMD: '',
      MIN_NEW_DEBS: '',
      ...env,
    },
  });
const output = (key: string) =>
  existsSync(out) && readFileSync(out, 'utf8').includes(`${key}=true`);
const complete = () => output('complete');
const worthwhile = () => output('worthwhile');

describe('scripts/ci-stage-apt-archives.sh', () => {
  it('copies the downloaded .debs into a cache directory that does not exist yet', () => {
    debs(archives, ['a', 'b', 'c', 'd', 'e']);
    writeFileSync(join(archives, 'lock'), ''); // non-.deb files are not staged
    const r = run();
    expect(r.status).toBe(0);
    expect(readdirSync(cache).sort()).toEqual(['a.deb', 'b.deb', 'c.deb', 'd.deb', 'e.deb']);
    expect(r.stdout).toContain('staged 5 .deb files, 5 new');
  });

  it('is not worthwhile one .deb below MIN_NEW_DEBS (default 5)', () => {
    debs(archives, ['a', 'b', 'c', 'd']);
    expect(run().status).toBe(0);
    expect(worthwhile()).toBe(false);
  });

  it('is worthwhile at exactly MIN_NEW_DEBS (default 5)', () => {
    debs(archives, ['a', 'b', 'c', 'd', 'e']);
    expect(run().status).toBe(0);
    expect(worthwhile()).toBe(true);
  });

  it('survives an empty archives directory (a install that died before apt fetched anything) and writes nothing', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('staged 0 .deb files, 0 new');
    expect(worthwhile()).toBe(false);
  });

  it('counts only .debs added beyond the restored set', () => {
    debs(cache, ['old1', 'old2', 'old3', 'old4', 'old5', 'old6']); // restored from the cache
    debs(archives, ['old1', 'old2', 'old3', 'old4', 'old5', 'old6', 'new1', 'new2']); // seeded + 2 downloaded
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('staged 8 .deb files, 2 new');
    expect(worthwhile()).toBe(false); // 6 restored .debs must not make 2 new ones look worthwhile
  });

  it('honours MIN_NEW_DEBS', () => {
    debs(archives, ['a', 'b']);
    run({ MIN_NEW_DEBS: '2' });
    expect(worthwhile()).toBe(true);
  });

  const script = (name: string, body: string): string => {
    const f = join(dir, name);
    writeFileSync(f, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(f, 0o755);
    return f;
  };

  it('runs the autoclean command before staging: what it removed from the archives is not staged', () => {
    debs(archives, ['a', 'b']);
    const marker = join(dir, 'autoclean-ran');
    const cmd = script('autoclean.sh', `ls "${archives}" > "${marker}"\nrm "${archives}/a.deb"`);
    expect(run({ AUTOCLEAN_CMD: cmd }).status).toBe(0);
    expect(readFileSync(marker, 'utf8')).toContain('a.deb'); // it ran while the archive was still there
    expect(readdirSync(cache)).toEqual(['b.deb']);
  });

  it('prunes a restored .deb that autoclean dropped from the archives, and keeps one it kept', () => {
    debs(cache, ['kept', 'superseded']); // restored
    debs(archives, ['kept', 'superseded', 'fresh']); // seeded + downloaded
    const cmd = script('autoclean.sh', `rm "${archives}/superseded.deb"`);
    const r = run({ AUTOCLEAN_CMD: cmd, MIN_NEW_DEBS: '1' });
    expect(r.status).toBe(0);
    expect(readdirSync(cache).sort()).toEqual(['fresh.deb', 'kept.deb']);
    expect(r.stdout).toContain('staged 2 .deb files, 1 new'); // new is counted against the pruned restored set
    expect(worthwhile()).toBe(true);
  });

  it('does not prune when autoclean failed, or when the archives hold no .debs at all', () => {
    debs(cache, ['restored']);
    debs(archives, ['other']);
    expect(run({ AUTOCLEAN_CMD: script('fail.sh', 'exit 3') }).status).toBe(0);
    expect(readdirSync(cache)).toContain('restored.deb'); // a failed autoclean (e.g. a held lock) is not a reason to prune
    rmSync(archives, { recursive: true });
    mkdirSync(archives);
    expect(run({ AUTOCLEAN_CMD: script('ok.sh', 'true') }).status).toBe(0);
    expect(readdirSync(cache)).toContain('restored.deb'); // an install that never seeded the archives must not empty the entry
  });

  it('defaults to `apt-get autoclean` (not clean, which would empty the archives before staging)', () => {
    debs(archives, ['a']);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'apt-args');
    writeFileSync(join(bin, 'apt-get'), `#!/usr/bin/env bash\necho "$*" > "${log}"\n`);
    chmodSync(join(bin, 'apt-get'), 0o755);
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ARCHIVES_DIR: archives,
        CACHE_DIR: cache,
        GITHUB_OUTPUT: out,
        SUDO: '',
      },
    });
    expect(r.status).toBe(0);
    expect(readFileSync(log, 'utf8').trim()).toBe('autoclean -qq');
  });

  it('copies and chowns through SUDO (the archives directory is root-owned), and the default is sudo', () => {
    debs(archives, ['a']);
    const log = join(dir, 'sudo-log');
    const stub = join(dir, 'sudo-stub');
    writeFileSync(stub, `#!/usr/bin/env bash\necho "$1" >> "${log}"\nexec "$@"\n`);
    chmodSync(stub, 0o755);
    expect(run({ SUDO: stub }).status).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['cp', 'chown']);
    expect(readFileSync(SCRIPT, 'utf8')).toContain('SUDO=${SUDO-sudo}');
  });

  it('runs the default autoclean through SUDO too (an unprivileged autoclean fails on the apt lock, silently skipping the prune)', () => {
    debs(archives, ['a']);
    const bin = join(dir, 'bin2');
    mkdirSync(bin);
    const log = join(dir, 'sudo-log2');
    writeFileSync(join(bin, 'apt-get'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(bin, 'apt-get'), 0o755);
    const stub = script('sudo-stub2', `echo "$1" >> "${log}"\nexec "$@"`);
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ARCHIVES_DIR: archives,
        CACHE_DIR: cache,
        GITHUB_OUTPUT: out,
        SUDO: stub,
      },
    });
    expect(r.status).toBe(0);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['apt-get', 'cp', 'chown']);
  });

  it('never prunes when the autoclean command is empty (disabled)', () => {
    debs(cache, ['restored']);
    debs(archives, ['other']);
    expect(run({ AUTOCLEAN_CMD: '' }).status).toBe(0);
    expect(readdirSync(cache).sort()).toEqual(['other.deb', 'restored.deb']);
  });

  // CodeRabbit on #608: a copy that fails for some .debs must not let the COMPLETE cache entry be published (it is immutable, and an
  // exact hit later skips staging and saving, so the missing packages could never be added). `complete=true` gates that save.
  it('reports complete=true when every archived .deb is staged intact', () => {
    debs(archives, ['a', 'b', 'c']);
    expect(run().status).toBe(0);
    expect(complete()).toBe(true);
  });

  it('does not report complete for an empty archives directory: an empty complete entry is as harmful as a partial one', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(complete()).toBe(false);
    expect(r.stdout).toContain('no .deb files found in');
  });

  it('does not report complete when ARCHIVES_DIR is missing', () => {
    rmSync(archives, { recursive: true, force: true });
    const r = run();
    expect(r.status).toBe(0);
    expect(complete()).toBe(false);
    expect(r.stdout).toContain('no .deb files found in');
  });

  it.skipIf(process.getuid?.() === 0)(
    'does not report complete when ARCHIVES_DIR is unreadable',
    () => {
      debs(archives, ['a']);
      chmodSync(archives, 0o000);
      try {
        const r = run();
        expect(r.status).toBe(0);
        expect(complete()).toBe(false);
      } finally {
        chmodSync(archives, 0o755);
      }
    },
  );

  it('does not report complete when the copy fails outright', () => {
    debs(archives, ['a', 'b']);
    const stub = join(dir, 'failing-sudo');
    writeFileSync(stub, '#!/usr/bin/env bash\n[ "$1" = cp ] && exit 1\nexec "$@"\n');
    chmodSync(stub, 0o755);
    const r = run({ SUDO: stub });
    expect(r.status).toBe(0); // the step itself must not fail the job
    expect(complete()).toBe(false);
  });

  it('does not report complete when only some .debs were copied and the repair copy fails too (a non-zero cp the script swallows)', () => {
    debs(archives, ['a', 'b', 'c']);
    const stub = join(dir, 'half-sudo');
    // copies the first .deb only, then reports failure
    writeFileSync(
      stub,
      `#!/usr/bin/env bash\nif [ "$1" = cp ]; then cp "${archives}/a.deb" "${cache}/"; exit 1; fi\nexec "$@"\n`,
    );
    chmodSync(stub, 0o755);
    expect(run({ SUDO: stub }).status).toBe(0);
    expect(readdirSync(cache)).toEqual(['a.deb']);
    expect(complete()).toBe(false);
  });

  it('counts .debs staged by the repair pass as new: a bulk copy that failed midway must not hide a worthwhile partial save', () => {
    debs(archives, ['a', 'b', 'c', 'd', 'e']);
    debs(cache, ['old']);
    const stub = join(dir, 'bulk-fails-sudo');
    // the bulk `cp -n` stages only a.deb, then fails; every later call (the per-file repair) works
    writeFileSync(
      stub,
      `#!/usr/bin/env bash\nif [ "$1 $2" = "cp -n" ]; then cp "${archives}/a.deb" "${cache}/"; exit 1; fi\nexec "$@"\n`,
    );
    chmodSync(stub, 0o755);
    expect(run({ SUDO: stub }).status).toBe(0);
    expect(readdirSync(cache).sort()).toEqual([
      'a.deb',
      'b.deb',
      'c.deb',
      'd.deb',
      'e.deb',
      'old.deb',
    ]);
    expect(complete()).toBe(true);
    expect(worthwhile()).toBe(true); // 5 new vs the restored set
  });

  it('repairs a staged .deb that differs from the archived one (a truncated copy from an earlier failed run), then reports complete', () => {
    debs(archives, ['a']);
    debs(cache, ['a']);
    writeFileSync(join(cache, 'a.deb'), 'trunc'); // same name, different bytes: `cp -n` alone would never replace it
    expect(run().status).toBe(0);
    expect(readFileSync(join(cache, 'a.deb'), 'utf8')).toBe('a'); // overwritten with the archived bytes
    expect(complete()).toBe(true);
  });

  it('repairs a staged .deb that has the SAME size but different bytes (the check is byte-for-byte, not a length check)', () => {
    debs(archives, ['a']);
    debs(cache, ['a']);
    writeFileSync(join(cache, 'a.deb'), 'Z'); // 1 byte like the archived 'a'
    expect(run().status).toBe(0);
    expect(readFileSync(join(cache, 'a.deb'), 'utf8')).toBe('a');
    expect(complete()).toBe(true);
  });

  it('does not report complete for a same-size differing .deb that cannot be repaired', () => {
    debs(archives, ['a']);
    debs(cache, ['a']);
    writeFileSync(join(cache, 'a.deb'), 'Z');
    const stub = join(dir, 'failing-sudo3');
    writeFileSync(stub, '#!/usr/bin/env bash\n[ "$1" = cp ] && exit 1\nexec "$@"\n');
    chmodSync(stub, 0o755);
    expect(run({ SUDO: stub }).status).toBe(0);
    expect(complete()).toBe(false);
  });

  it('does not report complete when a differing staged .deb cannot be repaired either', () => {
    debs(archives, ['a']);
    debs(cache, ['a']);
    writeFileSync(join(cache, 'a.deb'), 'trunc');
    const stub = join(dir, 'failing-sudo2');
    writeFileSync(stub, '#!/usr/bin/env bash\n[ "$1" = cp ] && exit 1\nexec "$@"\n');
    chmodSync(stub, 0o755);
    const r = run({ SUDO: stub });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('not staged intact: a.deb');
    expect(complete()).toBe(false);
  });

  it('repairs through SUDO as well: overwrite and re-own the file it replaced', () => {
    debs(archives, ['a']);
    debs(cache, ['a']);
    writeFileSync(join(cache, 'a.deb'), 'trunc');
    const log = join(dir, 'sudo-log-repair');
    const stub = join(dir, 'sudo-stub-repair');
    writeFileSync(stub, `#!/usr/bin/env bash\necho "$@" >> "${log}"\nexec "$@"\n`);
    chmodSync(stub, 0o755);
    expect(run({ SUDO: stub }).status).toBe(0);
    // the per-file chown takes `uid:gid` (this user, in that order) and the STAGED file
    const owner = `${process.getuid?.()}:${process.getgid?.()}`;
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.map((l) => l.split(' ')[0])).toEqual(['cp', 'chown', 'cp', 'chown']);
    expect(lines[2]).toBe(`cp -f ${archives}/a.deb ${cache}/a.deb`);
    expect(lines[3]).toBe(`chown ${owner} ${cache}/a.deb`);
    expect(complete()).toBe(true);
  });
});

#!/usr/bin/env node
// Point an npm dist-tag at the current version of every publishable @bugsee package.
//
//   node scripts/dist-tag-all.mjs --tag latest            # move `latest` to the version on main
//   node scripts/dist-tag-all.mjs --tag latest --dry-run  # show what would change, change nothing
//   node scripts/dist-tag-all.mjs --tag latest --allow-downgrade  # deliberately move a tag to a LOWER version
//
// The Release workflow runs it after publishing under another tag (`tag: beta` plus `also_latest`), so
// one release can update two dist-tags. In CI the auth is the OIDC trusted publisher. That needs the
// "Allow npm dist-tag" permission switched on in each package's trusted-publisher settings on
// npmjs.com (off by default; `npm trust` cannot set it), and npm >= 11.21.0 (12.x: >= 12.2.0).
// Run locally, it uses your `npm login`.
//
// It is idempotent: a package whose tag already points at the version is skipped, so a re-run after a
// partial failure finishes the rest. A real run waits up to 15 minutes for a just-published version
// to become readable (the registry lags behind a publish). It refuses to tag a version that is not on npm (a dry run, which
// comes before the publish, previews it instead), and stops at the first failure. It never moves a tag
// to a version lower than the one it points at (a hot fix on an older line must not replace a newer
// `latest`) unless `--allow-downgrade` is given; a dry run checks this too, so the release stops
// before anything is published.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPackages } from './check-publishable.mjs';

/**
 * A dist-tag name npm accepts and that cannot be mistaken for a version, a range or a flag. npm refuses
 * a tag that parses as a semver range, and the only letter-led ranges are the wildcards (`x`, `X.1`).
 */
export function validTagName(tag) {
  return (
    typeof tag === 'string' &&
    /^[a-z][a-z0-9._-]*$/i.test(tag) &&
    !/^v\d/i.test(tag) &&
    !/^[x](\.([x]|\d+)){0,2}$/i.test(tag)
  );
}

/** Two numeric identifiers (digits, no leading zeros) by value, exactly, however long they are. */
const compareDigits = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Semver precedence (semver.org §11): <0, 0 or >0; `undefined` when either is not a version. */
export function compareVersions(a, b) {
  const x = SEMVER.exec(a ?? '');
  const y = SEMVER.exec(b ?? '');
  if (!x || !y) return undefined;
  for (let i = 1; i <= 3; i++) {
    const d = compareDigits(x[i], y[i]);
    if (d !== 0) return d;
  }
  // A version without a prerelease ranks above any prerelease of it.
  if (!x[4] || !y[4]) return (x[4] ? -1 : 0) - (y[4] ? -1 : 0);
  const p = x[4].split('.');
  const q = y[4].split('.');
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const pn = /^\d+$/.test(p[i]);
    const qn = /^\d+$/.test(q[i]);
    if (pn && qn) return compareDigits(p[i], q[i]);
    if (pn !== qn) return pn ? -1 : 1; // numeric identifiers rank below alphanumeric ones
    return p[i] < q[i] ? -1 : 1;
  }
  return p.length - q.length;
}

/** What to do for one package, from the registry's current answers. */
export function plan({ version, onRegistry, current, allowDowngrade = false }) {
  // Before the publish check: the pre-publish dry run sees every new version as missing, and must
  // still stop a downgrade before anything is published.
  if (!allowDowngrade && (compareVersions(current, version) ?? 0) > 0) return 'downgrade';
  if (!onRegistry) return 'missing';
  if (current === version) return 'skip';
  return 'move';
}

/**
 * The tag's value from `npm view <pkg> dist-tags --json`. The whole map is read because npm's field
 * query treats a dot as a path (`dist-tags.rc.1` would look up `rc` then `1`). Anything unreadable
 * (empty for an unknown package, not JSON, not a string) means the package has no such tag.
 */
function tagValue(json, tag) {
  try {
    const value = JSON.parse(json)?.[tag];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/** A registry answer that only means "not there": an unknown package (E404). */
const notFound = (failure) =>
  /\bE404\b|404 Not Found/.test(`${failure?.stderr ?? ''}\n${failure?.message ?? ''}`);

/**
 * Move `tag` to each package's version. `npm(args)` runs npm and returns its trimmed stdout, throwing
 * on a non-zero exit (the error carries `stdout`/`stderr`). Returns the process exit code.
 */
export function tagAll({
  tag,
  dryRun,
  allowDowngrade = false,
  packages,
  npm,
  log,
  error,
  sleep = () => {},
  maxWaitMs = 0,
  pollMs = 20_000,
}) {
  if (!validTagName(tag)) {
    error('usage: node scripts/dist-tag-all.mjs --tag <dist-tag> [--dry-run] [--allow-downgrade]');
    return 2;
  }
  // Only "not found" means empty; any other failure (network, auth, registry outage) is not
  // evidence that a version is missing, so it stops the run instead of being misreported.
  const quiet = (args) => {
    try {
      return npm(args);
    } catch (failure) {
      if (notFound(failure)) return '';
      throw failure;
    }
  };
  let moved = 0;
  let skipped = 0;
  for (const { name, version } of packages) {
    let onRegistry;
    let current;
    let waited = 0;
    try {
      const readable = () =>
        quiet(['view', `${name}@${version}`, 'version', '--prefer-online']) === version;
      onRegistry = readable();
      // A publish is accepted at once but readable only minutes later, and this runs straight after
      // publish-all, so a real run waits for it. A dry run comes before the publish: nothing to wait for.
      for (waited = 0; !onRegistry && !dryRun && waited < maxWaitMs; ) {
        log(`waiting for the registry: ${name}@${version} is not readable yet`);
        sleep(pollMs);
        waited += pollMs;
        onRegistry = readable();
      }
      current = tagValue(quiet(['view', name, 'dist-tags', '--json', '--prefer-online']), tag);
    } catch (failure) {
      error(`${failure.stdout ?? ''}${failure.stderr ?? ''}`);
      error(
        `${name}: could not read the registry. Nothing was changed for it; re-running resumes.`,
      );
      return 1;
    }
    const action = plan({ version, onRegistry, current, allowDowngrade });
    if (action === 'downgrade') {
      error(
        `${name}: '${tag}' is ${current}, newer than ${version}; refusing to move it back. ` +
          'Pass --allow-downgrade if that is intended.',
      );
      return 1;
    }
    // A dry run comes before the publish, so the version not being on npm yet is expected there.
    if (action === 'missing' && !dryRun) {
      const after = waited ? ` (waited ${Math.round(waited / 1000)} s)` : '';
      error(`${name}@${version} is not on npm${after}; publish it before tagging it '${tag}'.`);
      return 1;
    }
    if (action === 'skip') {
      log(`skip     ${name}@${version} (already '${tag}')`);
      skipped++;
      continue;
    }
    log(
      `${dryRun ? 'dry-run ' : 'tag     '} ${name}: '${tag}' ${current || '(none)'} -> ${version}${action === 'missing' ? ' (not published yet)' : ''}`,
    );
    if (dryRun) {
      moved++;
      continue;
    }
    try {
      npm(['dist-tag', 'add', `${name}@${version}`, tag]);
      moved++;
    } catch (failure) {
      error(`${failure.stdout ?? ''}${failure.stderr ?? ''}`);
      error(
        `${name}: could not set '${tag}'. In CI, check that "Allow npm dist-tag" is enabled in this package's\n` +
          'trusted-publisher settings on npmjs.com and that npm is >= 11.21.0. Re-running resumes from here.',
      );
      return 1;
    }
  }
  log(
    `\n${dryRun ? 'would move' : 'moved'} ${moved}, ${skipped} already '${tag}', of ${packages.length}.`,
  );
  return 0;
}

/* v8 ignore start -- CLI entry: wires the real npm, registry and console into tagAll, which the tests drive */
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--tag');
  process.exit(
    tagAll({
      tag: i === -1 ? undefined : argv[i + 1],
      dryRun: argv.includes('--dry-run'),
      allowDowngrade: argv.includes('--allow-downgrade'),
      // Same 15-minute budget as release.sh's registry check; a synchronous sleep between polls.
      maxWaitMs: 15 * 60_000,
      sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
      packages: loadPackages().map(({ json }) => ({ name: json.name, version: json.version })),
      npm: (args) =>
        execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(),
      log: (text) => console.log(text),
      error: (text) => console.error(text),
    }),
  );
}
/* v8 ignore stop */

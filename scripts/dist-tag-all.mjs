#!/usr/bin/env node
// Point an npm dist-tag at the current version of every publishable @bugsee package.
//
//   node scripts/dist-tag-all.mjs --tag latest            # move `latest` to the version on main
//   node scripts/dist-tag-all.mjs --tag latest --dry-run  # show what would change, change nothing
//
// The Release workflow runs it after publishing under another tag (`tag: beta` plus `also_latest`), so
// one release can update two dist-tags. In CI the auth is the OIDC trusted publisher. That needs the
// "Allow npm dist-tag" permission switched on in each package's trusted-publisher settings on
// npmjs.com (off by default; `npm trust` cannot set it), and npm >= 11.21.0 (12.x: >= 12.2.0).
// Run locally, it uses your `npm login`.
//
// It is idempotent: a package whose tag already points at the version is skipped, so a re-run after a
// partial failure finishes the rest. It refuses to tag a version that is not on npm (a dry run, which
// comes before the publish, previews it instead), and stops at the first failure.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPackages } from './check-publishable.mjs';

/** A dist-tag name npm accepts and that cannot be mistaken for a version or a flag. */
export function validTagName(tag) {
  return typeof tag === 'string' && /^[a-z][a-z0-9._-]*$/i.test(tag) && !/^v\d/i.test(tag);
}

/** What to do for one package, from the registry's current answers. */
export function plan({ version, onRegistry, current }) {
  if (!onRegistry) return 'missing';
  return current === version ? 'skip' : 'move';
}

/**
 * Move `tag` to each package's version. `npm(args)` runs npm and returns its trimmed stdout, throwing
 * on a non-zero exit (the error carries `stdout`/`stderr`). Returns the process exit code.
 */
export function tagAll({ tag, dryRun, packages, npm, log, error }) {
  if (!validTagName(tag)) {
    error('usage: node scripts/dist-tag-all.mjs --tag <dist-tag> [--dry-run]');
    return 2;
  }
  const quiet = (args) => {
    try {
      return npm(args);
    } catch {
      return ''; // E404: not on npm, or no such tag yet
    }
  };
  let moved = 0;
  let skipped = 0;
  for (const { name, version } of packages) {
    const onRegistry =
      quiet(['view', `${name}@${version}`, 'version', '--prefer-online']) === version;
    const current = quiet(['view', name, `dist-tags.${tag}`, '--prefer-online']);
    const action = plan({ version, onRegistry, current });
    // A dry run comes before the publish, so the version not being on npm yet is expected there.
    if (action === 'missing' && !dryRun) {
      error(`${name}@${version} is not on npm; publish it before tagging it '${tag}'.`);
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
      packages: loadPackages().map(({ json }) => ({ name: json.name, version: json.version })),
      npm: (args) =>
        execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(),
      log: (text) => console.log(text),
      error: (text) => console.error(text),
    }),
  );
}
/* v8 ignore stop */

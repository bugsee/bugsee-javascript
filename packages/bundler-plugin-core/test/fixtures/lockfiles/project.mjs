// Writes the one tiny project every lockfile fixture is generated from (see generate.sh).
//
//   node project.mjs <outDir> <single|mono> <npm|yarn1|workspace> [--link] [--portal] [--catalog]
//                    [--no-workspaces] [--pm=<name@version>]
//
// It has what a lockfile reader must get right: scoped and unscoped registry packages, a devDependency, an
// optionalDependency, a peer (use-sync-external-store peers on react), an `npm:` alias, a git dependency, a
// `file:` directory and tarball, and (--link / --portal) link:, portal: and exec:. `mono` adds a second workspace
// package whose own dependencies must not leak into the app's. The flavour picks the spelling the package manager
// understands: `workspace:*` and `github:` shorthand (pnpm, Yarn Berry, Bun) or `*` and a git+https URL (npm, Yarn 1).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.COPYFILE_DISABLE = '1'; // macOS tar would add AppleDouble entries that confuse Yarn 1's extractor
const [out, shape, flavor, ...flags] = process.argv.slice(2);
const link = flags.includes('--link');
const catalog = flags.includes('--catalog');
const pm = (flags.find((f) => f.startsWith('--pm=')) ?? '').slice(5);
const ws = flavor === 'workspace' ? 'workspace:*' : '*';
mkdirSync(out, { recursive: true });
const w = (p, o) => { mkdirSync(join(out, p, '..'), { recursive: true }); writeFileSync(join(out, p), typeof o === 'string' ? o : JSON.stringify(o, null, 2) + '\n'); };
const appDir = shape === 'mono' ? 'packages/app' : '.';
// local file deps live next to the project root
w('local-dir/package.json', { name: 'local-dir', version: '1.0.0' });
w('gen.js', "require('fs').writeFileSync(execEnv.buildDir + '/package.json', JSON.stringify({ name: 'generated', version: '1.0.0' }));\n");
w('local-dir/index.js', 'module.exports = 1;\n');
mkdirSync(join(out, 'vendor'), { recursive: true });
w('tgz-src/package/package.json', { name: 'local-tgz', version: '1.0.0' });
execFileSync('tar', ['--format', 'ustar', '-czf', join(out, 'vendor/local-tgz-1.0.0.tgz'), '-C', join(out, 'tgz-src'), 'package']);
execFileSync('rm', ['-rf', join(out, 'tgz-src')]);
const rel = shape === 'mono' ? '../..' : '.';
const app = {
  name: shape === 'mono' ? '@fixture/app' : 'fixture-app',
  version: '1.0.0',
  private: true,
  ...(pm && shape === 'single' ? { packageManager: pm } : {}),
  dependencies: {
    '@sindresorhus/is': '4.6.0',
    debug: '4.3.4',
    react: '18.2.0',
    'use-sync-external-store': '1.2.0',
    'my-ms': 'npm:ms@2.1.3',
    'is-windows': flavor !== 'workspace' ? 'git+https://github.com/jonschlinkert/is-windows.git#1.0.2' : 'github:jonschlinkert/is-windows#1.0.2',
    'local-dir': `file:${rel}/local-dir`,
    'local-tgz': `file:${rel}/vendor/local-tgz-1.0.0.tgz`,
    ...(link ? { linked: `link:${rel}/local-dir` } : {}),
    ...(flags.includes('--portal') ? { portaled: `portal:${rel}/local-dir`, generated: `exec:${rel}/gen.js` } : {}),
    ...(shape === 'mono' ? { '@fixture/lib': ws } : {}),
    // --cred: a tarball URL carrying credentials, and a package from a private (token-authenticated) registry,
    // both served by cred-server.mjs with a fake token
    ...(flags.includes('--cred')
      ? { tb: 'http://deploy:FAKE-TOKEN-0123456789@127.0.0.1:47123/tb-1.0.0.tgz', '@private/priv': '1.0.0' }
      : {}),
  },
  devDependencies: { 'is-number': '7.0.0' },
  optionalDependencies: { 'ansi-regex': '5.0.1' },
};
// --same-spec (mono): each workspace declares the SAME relative spec `file:./vendor/shared-1.0.0.tgz`, which names a
// different tarball (and version) next to each package.json: what a Berry lockfile tells apart only by `::locator=`
const sameSpec = flags.includes('--same-spec');
const shared = (dir, version) => {
  w(join(dir, 'tgz-src/package/package.json'), { name: 'shared-tgz', version });
  mkdirSync(join(out, dir, 'vendor'), { recursive: true });
  execFileSync('tar', ['--format', 'ustar', '-czf', join(out, dir, 'vendor/shared-1.0.0.tgz'), '-C', join(out, dir, 'tgz-src'), 'package']);
  execFileSync('rm', ['-rf', join(out, dir, 'tgz-src')]);
};
if (sameSpec) {
  shared(appDir, '1.0.0');
  app.dependencies['shared-tgz'] = 'file:./vendor/shared-1.0.0.tgz';
}
if (catalog) app.dependencies['@sindresorhus/is'] = 'catalog:';
w(join(appDir, 'package.json'), app);
if (shape === 'mono') {
  w('package.json', { name: 'fixture-root', version: '1.0.0', private: true, ...(pm ? { packageManager: pm } : {}), ...(flags.includes('--no-workspaces') ? {} : { workspaces: ['packages/*'] }) });
  if (sameSpec) shared('packages/lib', '2.0.0');
  w('packages/lib/package.json', {
    name: '@fixture/lib', version: '2.0.0',
    dependencies: { 'p-limit': '3.1.0', ...(sameSpec ? { 'shared-tgz': 'file:./vendor/shared-1.0.0.tgz' } : {}) },
    peerDependencies: { 'is-plain-obj': '^3.0.0' },
    devDependencies: { 'is-plain-obj': '3.0.0' },
  });
}

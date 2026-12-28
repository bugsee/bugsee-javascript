import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SHIPPED_SCRIPTS } from './release-info';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  exports: Record<string, unknown>;
  files: string[];
  publishConfig: { exports: Record<string, unknown> };
};

describe('what hosts can import through `exports`', () => {
  it('exposes the full script, both sub-frame scripts, their checksums, the manifest and the schema', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual(
      [
        '.',
        './bridge-protocol.schema.json',
        './frame-iife',
        './frame-iife.sha256',
        './frame-mask-iife',
        './frame-mask-iife.sha256',
        './iife',
        './iife.sha256',
        './manifest.json',
        './package.json',
      ].sort(),
    );
  });

  it('points the script subpaths at the files the build writes (the names release-info knows)', () => {
    expect(pkg.exports['./iife']).toBe(`./dist/${SHIPPED_SCRIPTS.iife}`);
    expect(pkg.exports['./frame-iife']).toBe(`./dist/${SHIPPED_SCRIPTS.frame}`);
    expect(pkg.exports['./iife.sha256']).toBe(`./dist/${SHIPPED_SCRIPTS.iife}.sha256`);
    expect(pkg.exports['./frame-iife.sha256']).toBe(`./dist/${SHIPPED_SCRIPTS.frame}.sha256`);
    expect(pkg.exports['./frame-mask-iife']).toBe(`./dist/${SHIPPED_SCRIPTS.frameMask}`);
    expect(pkg.exports['./frame-mask-iife.sha256']).toBe(
      `./dist/${SHIPPED_SCRIPTS.frameMask}.sha256`,
    );
    expect(pkg.exports['./manifest.json']).toBe('./dist/manifest.json');
  });

  it('the schema subpath is a file that exists in the package, and it is published', () => {
    expect(pkg.exports['./bridge-protocol.schema.json']).toBe('./bridge-protocol.schema.json');
    expect(existsSync(new URL('bridge-protocol.schema.json', root))).toBe(true);
    expect(pkg.files).toContain('bridge-protocol.schema.json');
  });

  it('publishes the same subpaths it declares for the workspace, and never the build intermediates', () => {
    for (const subpath of Object.keys(pkg.exports).filter((s) => s !== '.')) {
      expect(pkg.publishConfig.exports[subpath], subpath).toBe(pkg.exports[subpath]);
    }
    expect(Object.keys(pkg.publishConfig.exports).sort()).toEqual(Object.keys(pkg.exports).sort());
    expect(pkg.files).toContain('dist');
    expect(pkg.files).toContain('!dist/*.metafile.json');
  });
});

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildManifest,
  describeFile,
  emitReleaseInfo,
  readProtocolVersion,
  SHIPPED_SCRIPTS,
  sha256Text,
} from './release-info';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('describeFile', () => {
  it('measures raw bytes, gzip bytes and the sha256 of the content', () => {
    const bytes = new TextEncoder().encode('console.log(1);'.repeat(40));
    const info = describeFile('a.js', bytes);
    expect(info.file).toBe('a.js');
    expect(info.sizeRaw).toBe(bytes.length);
    expect(info.sizeGzip).toBe(gzipSync(bytes).length);
    expect(info.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('sha256Text', () => {
  it('is the sha256sum format: digest, two spaces, the file name, a newline', () => {
    expect(
      sha256Text({ file: 'x.iife.js', sizeRaw: 1, sizeGzip: 1, sha256: 'ab'.repeat(32) }),
    ).toBe(`${'ab'.repeat(32)}  x.iife.js\n`);
  });
});

describe('readProtocolVersion', () => {
  it('reads the version from the protocol source', () => {
    expect(readProtocolVersion('/** v */\nexport const PROTOCOL_VERSION = 7;\n')).toBe(7);
  });
  it('refuses a source that does not define it', () => {
    expect(() => readProtocolVersion('export const X = 1;')).toThrow(/PROTOCOL_VERSION not found/);
  });
});

describe('buildManifest', () => {
  const file = (name: string, n: number) => ({
    file: name,
    sizeRaw: n,
    sizeGzip: n / 2,
    sha256: 'x',
  });
  it('takes the top-level sizes from the full bundle and lists every script', () => {
    const files = {
      iife: file('full.js', 200),
      frame: file('frame.js', 20),
      frameMask: file('mask.js', 10),
    };
    expect(buildManifest('1.2.3', 1, files)).toEqual({
      version: '1.2.3',
      protocol: 1,
      sizeRaw: 200,
      sizeGzip: 100,
      engineFloor: { chromium: 91, webkit: '15.0' }, // the declared floor, by default
      files,
    });
  });
  it('carries an engine floor when one is given', () => {
    const files = {
      iife: file('full.js', 2),
      frame: file('frame.js', 2),
      frameMask: file('mask.js', 2),
    };
    expect(buildManifest('1', 1, files, { chromium: 90, webkit: '15.0' }).engineFloor).toEqual({
      chromium: 90,
      webkit: '15.0',
    });
  });
});

describe('emitReleaseInfo', () => {
  it('writes a checksum per script and a manifest that matches the files', () => {
    const pkg = mkdtempSync(join(tmpdir(), 'release-'));
    dirs.push(pkg);
    mkdirSync(join(pkg, 'dist'));
    mkdirSync(join(pkg, 'src'));
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '9.9.9-test' }));
    writeFileSync(join(pkg, 'src', 'protocol.ts'), 'export const PROTOCOL_VERSION = 3;\n');
    writeFileSync(join(pkg, 'dist', SHIPPED_SCRIPTS.iife), 'full'.repeat(100));
    writeFileSync(join(pkg, 'dist', SHIPPED_SCRIPTS.frame), 'frame'.repeat(10));
    writeFileSync(join(pkg, 'dist', SHIPPED_SCRIPTS.frameMask), 'mask'.repeat(5));
    const manifest = emitReleaseInfo(pkg);
    expect(manifest.version).toBe('9.9.9-test');
    expect(manifest.protocol).toBe(3);
    expect(manifest.sizeRaw).toBe(400);
    expect(manifest.engineFloor).toEqual({ chromium: 91, webkit: '15.0' });
    expect(manifest.files.frame.sizeRaw).toBe(50);
    expect(manifest.files.frameMask.sizeRaw).toBe(20);
    expect(JSON.parse(readFileSync(join(pkg, 'dist', 'manifest.json'), 'utf8'))).toEqual(manifest);
    for (const key of ['iife', 'frame', 'frameMask'] as const) {
      const file = SHIPPED_SCRIPTS[key];
      const sum = readFileSync(join(pkg, 'dist', `${file}.sha256`), 'utf8');
      expect(sum).toBe(
        `${createHash('sha256')
          .update(readFileSync(join(pkg, 'dist', file)))
          .digest('hex')}  ${file}\n`,
      );
    }
  });
});

/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ENGINE_FLOOR, type EngineFloor } from './engine-floor';

/** One shipped IIFE file, as the manifest lists it. */
export interface ShippedFileInfo {
  file: string;
  sizeRaw: number;
  sizeGzip: number;
  sha256: string;
}

/**
 * What a host verifies at build time. `sizeRaw` / `sizeGzip` are the full bundle's (the top-frame script); `files` lists every
 * shipped script with its own size and checksum (`frame` is the much smaller sub-frame script, `frameMask` the
 * smaller one still that only masks).
 */
export interface WebViewManifest {
  version: string;
  /** The bridge protocol version the scripts speak (`b` on every message). */
  protocol: number;
  sizeRaw: number;
  sizeGzip: number;
  /** The oldest engines the scripts are proven to parse and run on (`engine-floor.ts`). */
  engineFloor: EngineFloor;
  files: { iife: ShippedFileInfo; frame: ShippedFileInfo; frameMask: ShippedFileInfo };
}

/** The shipped scripts, by manifest key. */
export const SHIPPED_SCRIPTS = {
  iife: 'bugsee-webview.iife.js',
  frame: 'bugsee-webview-frame.iife.js',
  frameMask: 'bugsee-webview-frame-mask.iife.js',
} as const;

/** Size and checksum of one built script. */
export function describeFile(file: string, bytes: Uint8Array): ShippedFileInfo {
  return {
    file,
    sizeRaw: bytes.length,
    sizeGzip: gzipSync(bytes).length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** The `<file>.sha256` text, in the `sha256sum` format (`shasum -a 256 -c` verifies it from the same directory). */
export function sha256Text(info: ShippedFileInfo): string {
  return `${info.sha256}  ${info.file}\n`;
}

/** The bridge protocol version, read from the single place that defines it. */
export function readProtocolVersion(protocolSource: string): number {
  const match = /export const PROTOCOL_VERSION = (\d+);/.exec(protocolSource);
  if (match === null) {
    throw new Error('release-info: PROTOCOL_VERSION not found in src/protocol.ts');
  }
  return Number(match[1]);
}

/** Builds the manifest from the described scripts. */
export function buildManifest(
  version: string,
  protocol: number,
  files: WebViewManifest['files'],
  engineFloor: EngineFloor = ENGINE_FLOOR,
): WebViewManifest {
  return {
    version,
    protocol,
    sizeRaw: files.iife.sizeRaw,
    sizeGzip: files.iife.sizeGzip,
    engineFloor,
    files,
  };
}

/** Reads `dist/` and writes `<script>.sha256` for each script and `manifest.json`. Run by the package's `build` after tsup. */
export function emitReleaseInfo(packageDir: string): WebViewManifest {
  const dist = join(packageDir, 'dist');
  const described = {} as Record<keyof typeof SHIPPED_SCRIPTS, ShippedFileInfo>;
  for (const key of Object.keys(SHIPPED_SCRIPTS) as Array<keyof typeof SHIPPED_SCRIPTS>) {
    const file = SHIPPED_SCRIPTS[key];
    const info = describeFile(file, readFileSync(join(dist, file)));
    writeFileSync(join(dist, `${file}.sha256`), sha256Text(info));
    described[key] = info;
  }
  const { version } = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    version: string;
  };
  const protocol = readProtocolVersion(
    readFileSync(join(packageDir, 'src', 'protocol.ts'), 'utf8'),
  );
  const manifest = buildManifest(version, protocol, described);
  writeFileSync(join(dist, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

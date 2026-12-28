/// <reference types="node" />
// `pnpm build` runs this after tsup: dist/<script>.sha256 and dist/manifest.json (see build/release-info.ts).
import { fileURLToPath } from 'node:url';
import { emitReleaseInfo } from '../build/release-info';

const manifest = emitReleaseInfo(fileURLToPath(new URL('..', import.meta.url)));
console.info(
  `@bugsee/webview ${manifest.version}: ${manifest.files.iife.sizeRaw} B raw / ${manifest.files.iife.sizeGzip} B gzip (full), ${manifest.files.frame.sizeRaw} B raw / ${manifest.files.frame.sizeGzip} B gzip (sub-frame), ${manifest.files.frameMask.sizeRaw} B raw / ${manifest.files.frameMask.sizeGzip} B gzip (sub-frame, masking only)`,
);

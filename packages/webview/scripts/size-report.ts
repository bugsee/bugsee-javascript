/// <reference types="node" />
// `pnpm --filter @bugsee/webview size:report` (after `pnpm build`): where the bytes of each shipped script come from.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatReport } from '../build/size-report';

for (const name of ['bugsee-webview', 'bugsee-webview-frame', 'bugsee-webview-frame-mask']) {
  const metafile = JSON.parse(
    readFileSync(fileURLToPath(new URL(`../dist/${name}.metafile.json`, import.meta.url)), 'utf8'),
  );
  console.info(formatReport(name, metafile));
}

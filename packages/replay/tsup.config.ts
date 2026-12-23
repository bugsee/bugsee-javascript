import { defineConfig } from 'tsup';
import { baseConfig } from '../../tsup.config.base';

// @bugsee/replay: lazy-loaded via the `replay` launch option. rrweb + fflate are external (declared deps).
export default defineConfig({
  ...baseConfig,
  // `./stream-encoder` is the export encoder alone (fflate + core types): a Node/Electron main builds replay.bin with it without loading rrweb.
  // `./gzip-worker-source` is the gzip worker's code as a string, for a page whose CSP allows a same-origin worker only (`compressionWorker.workerUrl`).
  entry: ['src/index.ts', 'src/stream-encoder.ts', 'src/gzip-worker-source.ts'],
});

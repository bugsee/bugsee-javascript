import { launch } from '@bugsee/cloudflare';
import { reportBlockWorker } from './edge-report-block-worker';

// Cloudflare package (needs nodejs_compat: it imports node:async_hooks, which also gives workerd a `setImmediate`).
export default reportBlockWorker(launch);

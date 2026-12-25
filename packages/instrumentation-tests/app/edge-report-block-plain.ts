import { launch } from '@bugsee/vercel-edge';
import { reportBlockWorker } from './edge-report-block-worker';

// The plain edge package on a workerd with NO compatibility flags: no `setImmediate`, only the timer turn.
export default reportBlockWorker(launch);

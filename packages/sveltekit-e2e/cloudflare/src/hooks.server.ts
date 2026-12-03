import { handleErrorWithBugsee } from '@bugsee/sveltekit';
import { createEdgeHandle, registerServerEdge } from '@bugsee/sveltekit/edge';

declare const __BUGSEE_ENDPOINT__: string;

const client = registerServerEdge('e2e-token', { endpoint: __BUGSEE_ENDPOINT__ });
export const handle = createEdgeHandle({ getClient: () => client });
export const handleError = handleErrorWithBugsee();

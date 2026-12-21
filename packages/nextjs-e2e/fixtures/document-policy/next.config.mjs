// Loaded with `--import tsx` (the e2e sets NODE_OPTIONS): `@bugsee/nextjs/config` resolves to TypeScript source in the repo.
import { withBugsee } from '@bugsee/nextjs/config';

export default withBugsee(
  {
    typescript: { ignoreBuildErrors: true },
    // The app's own policy on one route: the Bugsee token must be APPENDED to it, never replace it.
    async headers() {
      return [
        {
          source: '/own-policy',
          headers: [{ key: 'Document-Policy', value: 'force-load-at-top' }],
        },
      ];
    },
  },
  { jsProfilingDocumentPolicy: true, disabled: true },
);

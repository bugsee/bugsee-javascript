// The child `marker-rewrite.e2e.ts` SIGKILLs while it re-stores legacy report markers: it opens the REAL node marker store on the
// directory it is given, says `go`, and lists it (each legacy marker is re-stored under its fresh key, then its old file removed).
// With a third argument `n` it kills ITSELF between the two steps of its n-th re-store (the store's `afterRestore` seam): the state a
// random fresh key once turned into two incidents, reached every run rather than by a lucky timer.
import { createNodeReportMarkerStore } from '@bugsee/node-utils';

const dir = process.argv[2];
if (dir === undefined) throw new Error('marker-rewrite-child: no directory given');
const killAt = process.argv[3] === undefined ? undefined : Number(process.argv[3]);
let restored = 0;
const store = createNodeReportMarkerStore(dir, undefined, {
  afterRestore: () => {
    restored++;
    if (restored === killAt) process.kill(process.pid, 'SIGKILL');
  },
});
process.stdout.write('go\n');
store.list();
process.stdout.write('listed\n');

import { ObjectIs } from '@bugsee/util';

// Pairs ONE React-19 catch seen by two reporters: the root `onCaughtError` hook and the `BugseeErrorBoundary` that caught the value.
// The core dedups the two by INSTANCE, but a thrown PRIMITIVE (`throw 'x'`, `null`, `42`) has none, so both filed it (with differing
// `handled` flags). React 19 calls the root hook, then that boundary's `componentDidCatch`, in one synchronous callback, and hands the hook the
// catching boundary INSTANCE (`errorInfo.errorBoundary`). The hook registers its catch under that instance; the boundary claims the entry made
// for ITSELF and files; the hook's deferred report then finds its entry claimed and stands down: the boundary's classification wins, as it does
// for an Error. The key is the boundary instance, so another root's or another boundary's catch of an identical value and stack never pairs, one entry
// pairs with one catch (a second throw of the same primitive is never swallowed), and a boundary with no root hook registers nothing and leaves no
// residue. A React that does not pass the boundary (`errorBoundary` absent) never pairs: both file, as before. Only reporters that resolve their
// client through the SAME resolver (the same `getClient` function, or both the default carrier) pair: with differing resolvers the two reports can
// go to different clients, and standing down could then lose the value, so those keep the old behaviour (both file).

interface PendingCatch {
  readonly value: unknown;
  readonly boundary: unknown;
  readonly getClient: unknown;
  claimed: boolean;
}

const pending: PendingCatch[] = [];

/** Primitives only: an object or function has an identity the core dedups on. */
const isPrimitive = (value: unknown): boolean =>
  !((typeof value === 'object' && value !== null) || typeof value === 'function');

/** The root hook saw a boundary-caught `value` (the boundary instance React named). Returns the entry to hand to {@link settleCatch}. (An object is never claimed: see {@link claimCatch}.) */
export function registerCatch(value: unknown, boundary: unknown, getClient: unknown): PendingCatch {
  const entry: PendingCatch = { value, boundary, getClient, claimed: false };
  pending.push(entry);
  return entry;
}

/** The Bugsee boundary `boundary` FILED `value` (its report was delivered or is held for a launch in flight; a report with no client at all never calls this, so it cannot silence the hook's): claim the oldest still-unclaimed entry the root hook made for it. */
export function claimCatch(value: unknown, boundary: unknown, getClient: unknown): void {
  if (!isPrimitive(value)) return;
  const entry = pending.find(
    (p) =>
      !p.claimed &&
      p.boundary === boundary &&
      ObjectIs(p.value, value) &&
      p.getClient === getClient,
  );
  if (entry !== undefined) entry.claimed = true;
}

/** The deferred root-hook report is due (or finished with): whether a boundary claimed `entry`; drops it. */
export function settleCatch(entry: PendingCatch): boolean {
  const index = pending.indexOf(entry);
  if (index !== -1) pending.splice(index, 1);
  return entry.claimed;
}

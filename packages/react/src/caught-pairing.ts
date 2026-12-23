import { ObjectIs } from '@bugsee/util';

// Pairs ONE React-19 catch seen by two reporters: the root `onCaughtError` hook and the `BugseeErrorBoundary` that caught the value.
// The core dedups the two by INSTANCE, but a thrown PRIMITIVE (`throw 'x'`, `null`, `42`) has none, so both filed it (with differing
// `handled` flags). React gives both the same value and the same component stack, in one synchronous commit (the root hook first, the
// boundary's `componentDidCatch` right after). The hook registers its catch when React calls it; a Bugsee boundary that catches the same
// (value, stack) claims that entry and files; the hook's deferred report then finds its entry claimed and stands down: the boundary's
// classification wins, as it does for an Error. One entry pairs with one catch, so a second throw of the same primitive (another commit, another
// boundary) is never swallowed, and a boundary with no root hook registers nothing and leaves no residue.

interface PendingCatch {
  readonly value: unknown;
  readonly componentStack: string;
  claimed: boolean;
}

const pending: PendingCatch[] = [];

/** Primitives only: an object or function has an identity the core dedups on. */
const isPrimitive = (value: unknown): boolean =>
  !((typeof value === 'object' && value !== null) || typeof value === 'function');

/** React's `null` / absent stack and the boundary's `''` are the same "no stack". */
const normalize = (componentStack: string | null | undefined): string => componentStack ?? '';

/** The root hook saw a boundary-caught `value`. Returns the entry to hand to {@link settleCatch}. (An object is never claimed: see {@link claimCatch}.) */
export function registerCatch(
  value: unknown,
  componentStack: string | null | undefined,
): PendingCatch {
  const entry: PendingCatch = { value, componentStack: normalize(componentStack), claimed: false };
  pending.push(entry);
  return entry;
}

/** A Bugsee boundary FILED `value` (its report was delivered or is held for a launch in flight; a report with no client at all never calls this, so it cannot silence the hook's): claim the oldest matching, still-unclaimed root-hook entry (if any). */
export function claimCatch(value: unknown, componentStack: string | null | undefined): void {
  if (!isPrimitive(value)) return;
  const stack = normalize(componentStack);
  const entry = pending.find(
    (p) => !p.claimed && ObjectIs(p.value, value) && p.componentStack === stack,
  );
  if (entry !== undefined) entry.claimed = true;
}

/** The deferred root-hook report is due (or finished with): whether a boundary claimed `entry`; drops it. */
export function settleCatch(entry: PendingCatch): boolean {
  const index = pending.indexOf(entry);
  if (index !== -1) pending.splice(index, 1);
  return entry.claimed;
}

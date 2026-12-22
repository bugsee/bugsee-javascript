# Guarded deletion of drained legacy IndexedDB databases (#595 item 3)

Status: built, **opt-in, off by default** (`launch(token, { deleteDrainedLegacyDatabases: true | { minAgeMs } })` in `@bugsee/browser`,
`CoexistenceOptions.deleteDrainedLegacyDatabases` in `@bugsee/browser-utils`). Owner decision 2026-12-22 (option a on #595).
Code: `packages/browser-utils/src/legacy-cleanup.ts` (guards) and `coexistence.ts` (the pass report, the trigger).
Real-browser matrix: `packages/instrumentation-tests/test/legacy-cleanup.browser.e2e.ts` (Chromium, Firefox, WebKit; CI shard
`instrumentation-legacy-cleanup`). Findings below are the lines that file prints (`FINDING ...`).

## What is deleted, and when

Only where the launch keeps its data in the Storage Bucket (Chromium 122+). Anywhere else the default database IS the live one and is
never touched. The databases are `bugsee-<h>`, `bugsee-capture-<h>`, `bugsee-markers-<h>` of the DEFAULT IndexedDB, those that exist.

Guards (all must hold):

1. The recovery pass over the legacy set reports `{ sawLive, partial, errors, lateOutstanding, discovered }`; delete needs a clean one
   (nothing live seen, nothing partial or failed, no silent marker database owing a late pass), the late pass included.
2. Quiescence, right before the delete: every legacy store re-listed from the database itself (must be empty), the legacy localStorage
   journal re-read (no live pending marker), `navigator.locks.query()` re-read.
3. An exclusive Web Lock `bugsee/legacy-cleanup/<h>` (`ifAvailable`): of two new-SDK launches at most one deletes; the other typically reports `lock-busy` (other pairings are listed under the real-browser findings).
4. `deleteDatabase` `blocked` = failure, never awaited (it stays queued in the browser; see below).
5. A minimum age (default 7 days = the journal TTL): a localStorage clock `bugsee-legacy-cleanup:<h>` starts the first time the databases
   are seen drained and is started over whenever a launch that reaches the cleanup (legacy databases listed, option on) sees a live older tab, a leftover, or an unclean pass; a launch whose listing timed out or that found only a journal entry does not reach it. No localStorage = no clock = no delete.

Telling an older SDK from a newer one: every launch holds its instance lock `bugsee/<h>/<id>`; a launch that keeps its data in the bucket
also holds `bugsee/bucket/<h>/<id>`. A held instance lock WITHOUT the companion is an older SDK, alive (possibly about to write): it blocks the
delete, and so does a host that cannot list held locks. A dead sibling being recovered by a peer also shows as such a lock for the moment, which
fails safe (the cleanup waits for this launch's own bucket pass, so it is rarely the cause).

After a delete the legacy journal namespace (`<markerDb>:p:` and `:t:` only; the bucket's own is `<markerDb>:bucket:` and must not be matched)
is swept, EXCEPT a pending put still within the journal TTL (an older tab may have journaled it while the delete ran; the journal is its only copy). An older tab that later journals or writes again recreates what it needs and is recovered by the next launch (tested).

## What the real browsers do (Chromium (Playwright build 1228+), Firefox, WebKit: identical unless noted)

- **`deleteDatabase` with another open connection**: `versionchange` fires at the connection (`newVersion` null); a handler that closes it lets
  the delete proceed with no `blocked`; one that ignores it gets `blocked` on the delete request within 1-15 ms. Same in all three engines.
- **A queued (blocked) delete keeps working against the old connection's world**: the old connection can still WRITE (`ok` in all three), a NEW
  `open()` of that name stays pending until the old connection closes (so even our own read of the database hangs: an `inspect` that opens it
  deadlocks), and when the old connection closes the delete completes and **removes whatever it wrote meanwhile** (all three: keys `{}` after).
  This is the one way the feature can lose an old tab's data (see residual risk).
- **Web Locks**: `request(name, { ifAvailable: true })` calls back with `null` while held; `query()` lists `{ clientId, mode, name }` for held
  locks (all three); a lock is acquirable right after its holder releases. A lock held for a tab's life is gone when the tab closes.
- **Two new tabs racing the cleanup** (3 rounds per engine): mostly `["deleted","lock-busy"]`; the other pairings seen over repeated runs were `["deleted","too-young"]` (the loser's clock restarted after the winner cleared it; superseded by the `gone` outcome), `["live-sibling","too-young"]` (a peer's recovery lock read as an older tab: fail-safe) and `["blocked","lock-busy"]` (a peer's connection still opening when the versionchange fired: the delete queued and completed when it closed; a new-SDK peer only reads). The test asserts at most one deleter, no errors other than the told `blocked`/`failed` signals, nothing delivered twice, and the databases gone after the next launch.
- **localStorage at quota** (filled to the brim): the clock cannot be written, so nothing is ever deleted; the incidents are still delivered.
  A throwing or undefined `localStorage` getter: `unsupported`, same.
- **Storage Buckets**: Chromium only. Firefox/WebKit have none, so the cleanup never runs there by design (the matrix runs the same two-universe
  shape there with a bucket SIMULATED as a name prefix in the default IndexedDB, to exercise the real `deleteDatabase`, locks and localStorage).
- Chromium's CDP `Storage.overrideQuotaForOrigin` has no effect in headless (50 MB written past a 3 MB override), so IndexedDB quota is not
  exercised beyond #597's e2e; the cleanup path only reads, deletes and writes one localStorage key.
- A page closed or reloaded around the cleanup (8 rounds per engine: close or reload, with a pending incident being recovered or with nothing pending so the
  interrupted launch is at the delete itself; varying delay; the test cannot prove a `deleteDatabase` was
  in flight at that instant): whatever databases remain are empty, and every pending incident was delivered at least once (counted in localStorage, so a closed page cannot lose the count).

## Residual risk (why it is off by default)

1. **A connection-holding old tab with no Web Lock** that ignores `versionchange` (not our own old builds: since #107 they close on
   `versionchange` and hold the lock, both tested) gets `blocked` -> the delete is queued -> whatever that tab writes afterwards is deleted when it
   closes. We cannot cancel a queued delete, cannot see other realms' connections, and cannot make a delete conditional on emptiness. The
   quiescence re-check narrows the window to "between the re-check and the delete"; the blocked case widens it to "until that tab closes".
2. An old tab with the lock but whose data lands exactly between the re-check and the delete.
3. The age clock is kept only by launches that opted in. A launch without the option still recovers an older tab's leftovers but does not
   restart the clock, so opt in on every entry point of an origin (every tab that launches the SDK; workers cannot take part: they have no localStorage and `@bugsee/webworker` exposes no such option), or the quiet period can be
   shorter than `minAgeMs` (the databases are empty by then: no incident is lost). The age gate also only counts launches that happen: a rarely used app may need a long time to reach it; a heavily used one reaches it fast.
4. A recovery lock held on a dead sibling by a peer, or a new tab in the instant between its instance lock and its companion lock being granted,
   is indistinguishable from an older live tab: the cleanup then waits (never wrongly deletes).
5. A delete that never answers within the deadline is reported as `blocked` (it is as queued); a key listing that never answers (an open queued
   behind another launch's blocked delete) is a `failed` outcome that releases the cleanup lock rather than holding it.

## Recommendation

Keep it OFF by default for now. Cost of leaving it off: empty databases in the host's own IndexedDB (a few KB each), a clean
`indexedDB.databases()` list. Cost of a wrong delete: an incident silently lost. Enabling by default is reasonable once the pre-bucket SDK
population is gone, which needs a "released versions" signal the SDK cannot know alone: ship the default flip in a release at least one
journal TTL (7 days) after the last version that wrote the default database stopped being served, and keep the option as an opt-out. A `blocked` or `failed`
outcome is told to the launch's `onError` (`legacy IndexedDB cleanup: the delete of the drained default databases ended blocked`): that is the
signal to watch. It is not proof of an older tab (two new-SDK tabs racing can produce it too, harmlessly), so read it as a rate: a field
build where it is frequent, or where it appears with a single tab, means do not flip the default.

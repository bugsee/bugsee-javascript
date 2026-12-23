# Bounding DOM-capture cost on massive DOM changes (#477)

Research for issue #477 (follow-up to #467; baseline from #472; implementation home for the serializer work is #473).
Question: how to make sure that capturing a massive DOM change never causes visible jank, wherever the fix belongs
(SDK, the `bugsee/rrweb` fork, or both), without weakening the privacy guarantees.

**Short answer.** Today one snapshot of the 50k-element page is one ~175 ms task and one 500-row mutation batch is one
~290 ms task (about 90 ms of that is a forced layout). Then the SDK adds 55-75 ms more per big event behind
`addEntry` (unmeasured until now), plus 55-100 ms per big event at report time.
- **Serializer:** three output-identical changes cut the snapshot by 27 %, the batch by 22 % and `matches()` calls by
  80 %.
- **Storm switch:** a too-large batch becomes one fresh snapshot. That cuts the batch's bytes by a third and, with the
  serializer changes, its recorder time by 35 %.
- **Coalescing:** emitting mutation callbacks once per window cuts a re-render storm's cost by 72 % and its bytes by 92 %.
- **Off the main thread:** everything after the first `JSON.stringify` can move.

Getting every single task under ~50 ms needs a time-sliced snapshot. That is feasible but is the riskiest item (the
consistency protocol is described below), so it is ranked last.

## How it was measured

- Page: the #472 synthetic table, 500 `tr.bs-table-data-row`, 53,508 elements, 68,012 nodes, SDK default masking
  (`resolveReplayMaskingOptions({})`: all text and inputs masked, media blocked).
- Machine: Apple M4 Pro, macOS 27.3, Chromium 159 headless (Playwright 1.65), Node 26.13. Same machine as the #472
  baseline; noise 5-15 % (p95 / median). Medians of 5-9 fresh pages.
- Tools (new, opt-in, under `packages/instrumentation-tests/bench/replay-capture/research/`):
  - `probe.mts` / `probe-page.ts`: the three #472 phases driven one at a time from Node, so a phase can be wrapped in a
    CDP CPU profile (`--profile`), have its `matches`/`closest`/`getBoundingClientRect` calls counted (`--count`), have
    its events dumped (`--dump`), run against another fork build (`--record <esm>`), with research flags (`--flags`),
    with the page's own layout read before the recorder runs (`--layout-first`), or a churn scenario instead
    (`--churn 60x20[:tail]`). Every run fails on a masking leak or a missing control text, churn runs included. A
    `--no-record` baseline (allowed only with `--churn`) is checked for leaks only.
  - `downstream.mts` / `downstream-page.ts`: times the SDK's per-event steps behind `addEntry` and the off-main-thread
    options on a dumped event.
- Fork variants: `rrweb-fork-variants.patch` in this folder, against `bugsee/rrweb` `bugsee-port-2.4.0` at `306ae824`
  (the source of the vendored `record.js`: an unpatched rebuild reproduces its sha256 `a3ddbc58…` byte for byte). Each
  variant is behind a runtime flag (`globalThis.__rr477`), so one build A/B-tests all of them; it is a research patch,
  not for merge. Build recipe as in `vendor/rrweb-record/README.md`.

Reproduce, from `packages/instrumentation-tests`:

```
pnpm exec tsx bench/replay-capture/research/probe.mts --runs 9 --layout-first                          # vendored bundle
pnpm exec tsx bench/replay-capture/research/probe.mts --runs 9 --layout-first --record <fork>/record.min.js \
    --flags '{"v2":true,"v3":true,"v4":true}'
pnpm exec tsx bench/replay-capture/research/probe.mts --runs 1 --record <fork>/record.js --profile out/ --count
pnpm exec tsx bench/replay-capture/research/probe.mts --runs 5 --churn 60x20:tail --flags '{"v6":200}' --record …
pnpm exec tsx bench/replay-capture/research/downstream.mts <dir from --dump>
```

## 1. Why the batch is 8.5 MB when a snapshot of the same rows is 5.7 MB

Measured on the dumped events (`checkout.json` vs `mutation.json`):

| | full snapshot | mutation batch |
|---|---|---|
| event JSON | 5,866,004 B | 8,746,733 B |
| nodes carried | 68,001 (tbody subtree) | 68,000 adds |
| node fields (type, tagName, attributes, textContent, id, isSVG) | 4,982,605 B | 5,029,614 B |
| per-add wrapper `{"parentId":…,"nextId":…,"node":…}` | (implicit in nesting) | **2,793,014 B, 41 B per node** |
| gzip -6 | 318,065 B (18.4x) | 671,587 B (13.0x) |

- The payloads are the same: identical text (267,978 chars of masked text in both), identical attributes, no
  duplicated subtree, no double serialization, no attribute or text churn in the batch (`texts: 0`, `attributes: 0`).
- The difference is the flat wire format. rrweb serializes every added node separately (`skipChild: true`) and
  links it with `parentId` and `nextId`, where the snapshot links children by nesting. That is 41 bytes per node,
  32 % of the event. Ids are also one digit longer (new ids count up from 68,019): +47 KB.
- It compresses worse too (13x vs 18x): the parent/next ids are high-entropy numbers.

Can it shrink without losing fidelity?
- Nested adds (one add per top-level added subtree, children nested as in the snapshot) would remove the 2.8 MB. But
  the rrweb replayer builds every add with `skipChild: true` and ignores `node.childNodes`
  (`replay/index.ts` `applyMutation`, `rebuild.ts` `buildNodeWithSN`). So it is a wire-format change that needs a
  player change and a version flag. **Not recommended** on its own: the storm switch (section 4) gets the same bytes
  for a large batch with no player change.
- Dropping the always-empty `"childNodes":[]` on adds would save 856 KB (10 %). It needs a check that the dashboard's
  player tolerates a missing `childNodes` with `skipChild`. Low value; listed, not ranked high.

## 2. Where the main-thread time goes

### Recorder (fork), CPU profiles of one run, readable build

Snapshot (`checkout`, ~185 ms inclusive):

| cost | ms | note |
|---|---|---|
| `needMaskingText` → `distanceToMatch` → `matches` | 58-65 (~33 %) | computed for EVERY node, though only text nodes use it; each call walks every ancestor to the root (`maskAllText` finds no unmask mark) |
| `serializeElementNode` self | 35-42 | attribute loop and `maskAttributeFn` per attribute; `scrollLeft`/`scrollTop` reads ~16 ms; `customElements.get` per element ~5 ms |
| `serializeNodeWithId` self | 21-32 | a 30-field options object rebuilt per element; `delete serializedNode.needBlock` ~8 ms |
| `_isBlockedElement` | 13-16 | 2 `matches` per element (unblock, then block) |
| GC | 15-20 | |
| `mirror.add` | 11-15 | |
| untainted DOM accessors | 9-18 | `dom.parentNode`/`childNodes` via cached getters |

Counts: **801,046 `matches()` calls per snapshot** (about 12 per node, at an average depth of ~12) and 1,000
`getBoundingClientRect` (the blocked `<img>` placeholders). The mutation batch makes 869,001 `matches()`.

Mutation batch (~300 ms): the same serializer costs plus:
- **About 90 ms of forced layout.** The first `getBoundingClientRect` on a blocked placeholder forces layout of all
  68k freshly inserted nodes. The browser would do this layout at the next frame anyway, so it is moved forward, not
  added. But it lands in the same long task. With the page's own layout read first (`--layout-first`), the batch drops
  from 289-299 ms to 197-205 ms.
- `emit` loop plus `genAdds`/`isBlocked` ~35-45 ms: Set bookkeeping and one more block check per added node.

Regression note: upstream rrweb 2.4.0 *inherits* `needsMask` down the snapshot recursion (the ancestor walk happens only
at the root). The fork replaced that with a per-node walk to get nearest-wins mask/unmask, which made the snapshot pay
`nodes × depth` selector checks. The cache below restores O(1) per node with the fork's nearest-wins semantics.

### SDK, behind `addEntry` (not measured by #472: its provider mode stubs the aggregator)

Per big event, synchronous on the main thread (largest event of each phase, `downstream.mts`):

| step (where) | snapshot 5.7 MB | batch 8.5 MB |
|---|---|---|
| iframe guard + URL scrub walks (`recorder.ts`, provider − raw in #472) | +20-34 ms | +7 ms |
| `JSON.stringify` of the event (`capture-data-entry.ts`), first time on fresh objects | 15-22 ms | 21-30 ms |
| `utf8ByteLength` of the serialized record (IDB backend, for the byte cap) | 3.7 ms | 7.2 ms |
| `JSON.stringify` of the envelope that holds the already-serialized string (`idb-chunk-backend.ts` `enc`; grows it 16-18 %) | 9.9 ms | 15.1 ms |
| `TextEncoder.encode` | 6.0 ms | 8.9 ms |
| `objectStore.put` (sync clone part) | 1.0 ms | 1.6 ms |
| **total behind `addEntry`** | **~55-75 ms** | **~60-70 ms** |

At report time (`stream-encoder.ts`, still main thread): `JSON.parse` of the stored record 10-14 ms, `JSON.stringify`
again, then fflate gzip **55 ms / 101 ms** per big event, then the gzip output is deflated a second time by the zip
(`bundle-stream-assembler.ts`), which buys nothing.

Side finding (durability, not jank), `idb-chunk-backend.ts` `enqueue` (313-324). The loop evicts the OLDEST pending
writes while `pendingBytes + bytes > maxPendingBytes` (8 MiB) and any are left. It never drops the incoming write, so an
oversized entry is still queued (a test pins that). The encoded batch event is ~10 MB. While IndexedDB is slow or
stalled (the case the cap exists for):
1. The batch event evicts every write queued ahead of it, possibly the full snapshot it depends on.
2. Once queued, it keeps `pendingBytes` over the cap, so the NEXT append of any size (a mousemove) evicts the batch
   itself.

Crash recovery can then have neither the snapshot nor the batch. Live reports still have them (they serve unlanded
records), so this is crash durability only. Not evicting on the way in is not enough. A fix has to treat an
oversized record as unsheddable until it lands, or split it, or bound it before it is queued.

Cadence: browser launch sets `checkoutEveryNms` to 30 s for the default 60 s window. On this page that is a
~180 ms + ~70 ms main-thread hit every 30 s even when nothing changes.

## 3. Scheduling: can capture be split so no task exceeds ~50 ms?

Granularity is not the problem: one row subtree serializes in ~0.3 ms, so 50 ms slices are easy to cut. Consistency is
the problem.

**Mutation batch.** The `MutationObserver` delivers the whole batch in one callback, but rrweb already separates *recording*
(`processMutation`: cheap, builds `addedSet`) from *serializing* (`emit`: the cost). `emit` reads the **live** DOM, and
rrweb's replay of adds is idempotent for a node whose id is already in the mirror (`buildNodeWithSN` returns the
mirrored node when its meta matches). So emitting a batch in slices is safe if every slice works on a stable view, and
the mutations that arrive between slices go into the same buffer and are processed before the slice that would serialize
them. The coalescing prototype (V6, section 4) already defers `emit` to a later task with correct output. Slicing
`emit` itself means keeping its iterator state (`addedSet` iteration, `missingParents`, `droppedSet`) across tasks and
re-checking `inDom`/`removesSubTreeCache` on resume. That is moderate work, all in `mutation.ts`.

**Full snapshot.** This is harder. rrweb locks the mutation buffers during a snapshot and replays what happened during
it as mutations against the new mirror (`takeFullSnapshot` lock/unlock). With yielding:
- a node added between slices into a not-yet-serialized region is in the snapshot AND in `addedSet`: harmless (the
  replay is idempotent, see above);
- a node removed before its region is serialized never gets an id; its removal is skipped (`processMutation` ignores
  nodes the mirror does not have): harmless;
- attribute and text changes: re-applied with the same value: harmless;
- **a node MOVED from an already-serialized region into a not-yet-serialized one is serialized twice with the same
  id.** The replayer builds two DOM nodes, the mirror keeps the second, and the later move mutation leaves the first as a
  ghost. This is the real hazard. The fix is to record every node that a `childList` mutation touches during the
  snapshot (the buffer already sees them) and, when a later slice meets a node that is already in the mirror, skip it
  and let the queued move mutation place it.

Clarity is the only recorder in the survey that does this (30 ms budget per task, idle-callback yield, mutations
queued and applied after discovery; section 7). An alternative, `document.documentElement.cloneNode(true)` followed by
serializing the clone asynchronously, is **rejected**: the clone loses scroll positions, CSSOM changes
(`insertRule`), canvas content, closed shadow roots and layout (blocked placeholder sizes). Pairing clone nodes back to
live nodes for the mirror is another full walk.

Privacy under slicing: masking runs inside `serializeNode` at the moment a node is serialized, against the live DOM.
So a node serialized after a mask mark appears is masked, and "mask before serialize" holds for every node. But the fork
does NOT re-mask text it has already serialized when a mark is added later. Its attribute handler records the
attribute change; text is only re-masked by the character-data handler. A sliced snapshot therefore stretches "capture
time" over several tasks. Text serialized in slice 1 stays as it was if a mask mark lands before slice 2. That is the
same thing that happens today when a mark is added after a snapshot, but the window is now inside one snapshot.
Implementation (#484) must pick one of these and test it:
- (a) Accept capture-time semantics and document them.
- (b) On a `class`/attribute mutation during an unfinished snapshot, re-run the mask decision for the affected subtree
  and rewrite its already-serialized text nodes before the snapshot is emitted.
- (c) Abandon and restart the snapshot when a mutation could change a mask or block decision.

(b) is the fail-closed choice.

Primitive: `scheduler.yield()` where available (Chromium 129+), else `MessageChannel`. Not `requestIdleCallback`, which
can starve a busy page for seconds, and not `setTimeout(0)`, which is clamped to 4 ms after nesting. A snapshot must
also finish before the next checkout or the session stop, so it needs a deadline after which it runs to completion
synchronously.

## 4. Backpressure and degradation

**Storm mode (V5): a batch that adds more than a threshold becomes one fresh full snapshot.** Prototype:
`genAdds` stops walking once `addedSet` passes the threshold, `emit` drops the buffer and calls `takeFullSnapshot(true)`.
The replay is exact by construction (a full snapshot of the current state), and masking is the same code path.

| 500-row batch (layout charged to the page) | recorder ms | KB |
|---|---|---|
| mutation batch, today | 193.6 | 8,542 |
| storm switch alone (earlier run: 199.6 → 173.2) | −13 % | 5,775 |
| storm switch + serializer changes V2-V4 | **125.6 (−35 %)** | **5,775** |

The page here is nothing but the table, so a snapshot costs about what the batch does. On a real page the snapshot
also pays for everything else, so **the threshold must be relative to the page**: switch when the batch adds more than
some fraction (start at 50 %) of the nodes in the mirror, or when its estimated cost exceeds a snapshot's. Rate-limit it
(at most one storm snapshot per N seconds; between them, fall back to emitting the batch) so a page that churns forever
does not snapshot forever. A storm snapshot also resets the replay base, which the SDK's byte cap logic already handles
for checkouts.

**Coalescing (V6): emit buffered mutations once per window instead of once per callback.** Prototype: `processMutations`
records into the buffer and arms one timer per window. Recorder overhead (total main-thread task time minus the same run
without a recorder), 60 frames:

| scenario | today | window 50 ms | window 200 ms | V2-V4 | V2-V4 + 200 ms |
|---|---|---|---|---|---|
| scroll: 20 rows leave the top, 20 new rows join the bottom, per frame | 823 ms, 20.7 MB | 809 ms | 761 ms | 613 ms | 638 ms |
| re-render: the same 20-row block is replaced every frame | 813 ms, 20.7 MB | 299 ms, 5.5 MB | **227 ms, 1.7 MB** | 628 ms | **267 ms, 1.7 MB** |

(Medians of 5. The CDP task-time delta is noisy, ±15 % between batches of runs, so compare within a row. Every run
passed the leak and control check.)

Coalescing only helps when nodes die inside the window (animations, live-updating blocks, flickering tooltips). There a
200 ms window removes ~72 % of the cost and 92 % of the bytes. It does nothing for a list that keeps its new rows (every
row has to be serialized once anyway). The cost to fidelity is that the replay shows that region at window granularity
(5 fps at 200 ms) and up to one window late. A good policy is to coalesce only while the page is in a storm (for
example, more than N adds per second), so ordinary interactions keep exact timing. `takeFullSnapshot` already flushes
the buffer (unlock → emit), so a checkout never loses buffered changes.

Existing rrweb knobs do not help. `sampling` has no mutation option, `slimDOMOptions` trims bytes not traversal, and
`checkoutEveryNth`/`Nms` only add snapshots.

## 5. Per-node work (implementation: #473)

All prototyped, measured with the vendored (minified) form, **byte-identical output** (events compared with timestamps
stripped). Masking leak checks pass in every run. The fork's jsdom suites (`rrweb-snapshot` 190 tests, `rrweb` record
162 tests) pass the same with the flags forced on as without. The browser-based suites need their own environment and
did not run in either configuration.

Set A, 7 runs, layout NOT moved (the batch includes ~90 ms of forced layout), median ms:

| variant | start | checkout | batch |
|---|---|---|---|
| today | 179.5 | 175.2 | 298.9 |
| V1: mask decision only for text nodes | 145.7 | 152.1 | 265.8 |
| V2: per-pass mask-state cache by inheritance (implies V1) | 146.7 | 136.9 | 262.7 |
| V3 alone: block check before unblock | 178.9 | 177.1 | 295.3 |
| V2 + V3 | 142.8 | 132.4 | 258.1 |

Set B, 9 runs, `--layout-first` (the page pays its own layout, so the batch is the recorder's work only), re-run after
the review fixes:

| variant | start | checkout | batch | first `JSON.stringify` (checkout / batch) | `matches()` per snapshot |
|---|---|---|---|---|---|
| today | 173.6 | 173.7 | 193.6 | 21.6 / 30.6 ms | 801,046 |
| V2 + V3 + V4 (no `delete`, hyphen guard on `customElements.get`, a stable child copy without `Array.from`) | **129.4** | **126.2 (−27 %)** | **151.0 (−22 %)** | **18.0 / 22.2 ms** | 164,033 |

(V2 + V3 alone measured 134.8 / 161.0 for checkout / batch in an earlier run of this set.)

- **V1** is trivially exact: `needsMask` is consumed only by `serializeTextNode`.
- **V2** (`needMaskingTextCached`): an element's state is its own mark (mask beats unmask at equal distance, as
  nearest-wins does at distance 0), else its parent's, else `maskAllText`. Cached in a `WeakMap` that lives for ONE
  pass (one snapshot, one `emit`) and is reset at the start of each, so a class changed between passes cannot be
  served stale. It works for mutation adds too (the parent is looked up in the cache), which upstream's recursion-only
  inheritance does not cover. Any shadow root on the way up falls back to the full walk, because the mask walk crosses
  the boundary and the unmask walk does not (P5c). A selector that throws answers like the original. Privacy proof
  obligations for #473: the property test "cached == uncached" over random trees × random mask/unmask marks × shadow
  roots, plus the existing P5c tests.
- **V3**: test `unblockSelector` only when the element is actually blocked. Saves one `matches` per element. The
  original fails closed when the unblock selector throws (every element blocked); kept by validating the selector once
  per selector string. Small gain alone (within noise), worth it with V2.
- **V4**: `delete serializedNode.needBlock` turns 53k objects into slow dictionaries. That costs ~8 ms in the serializer
  and makes **every later `JSON.stringify` of the event 17-27 % slower** (21.6 → 18.0 ms for the snapshot, 30.6 → 22.2 ms for the batch). Assigning `undefined` gives
  identical JSON. `customElements.get` only for names containing `-` (a valid custom element name always has one).
- Not done, noted: `scrollLeft`/`scrollTop` reads on every element in a full snapshot (~16 ms, and they force layout
  when it is dirty). Restricting them to elements that can scroll needs a computed-style read, which costs more.
  Revisit with a "scrolled elements" set fed by the scroll observer. The forced layout from `getBoundingClientRect` of
  blocked placeholders (~90 ms on a freshly inserted batch) could be deferred: emit the placeholder, then its size as an
  `rr_width`/`rr_height` attribute mutation after the next frame. The replayer already applies those (P7 uses them). It
  removes the layout from the recorder's task, at the cost of a placeholder without a size for one frame.
- Fidelity bug found by reading (not reproduced): `genAdds` uses `isBlocked(n, blockClass, blockSelector, false)`, which
  ignores `unblockSelector`, while the serializer honours it. So an element matching both `blockSelector` and
  `unblockSelector` is recorded WITH children in a snapshot but WITHOUT children when it is added by a mutation. Fail
  closed, so not a leak, but replays differ.

## 6. Off the main thread

Workers have no DOM. Serialization, mask and block decisions and layout reads cannot move, and masking must stay
before anything leaves the page. What can move is everything after the event exists:

| hand-off (per big event) | main-thread cost |
|---|---|
| `postMessage(eventObject)` (structured clone of the tree) | 14-18.5 ms sync, 29-38 ms round trip |
| `postMessage(jsonString)` | **0.4-0.6 ms** |
| `TextEncoder` + transfer of the `ArrayBuffer` | 6-7 ms |

So: stringify once on the main thread (unavoidable for the byte accounting, and 30 % cheaper with V4), post the
string, and do everything else in the worker: UTF-8 length, the IndexedDB envelope, `TextEncoder`, the IndexedDB put
(IndexedDB works in workers), and compression. That moves **~20-35 ms per big event** off the capture path (more once compression moves too) and the
**55-100 ms gzip per big event** off the report path. Posting objects and stringifying in the worker (as Highlight
and OpenReplay do) is slower on the main thread than stringifying here: the clone costs about as much as the stringify.

Two constraints:
- CSP: a Blob/`data:` worker is blocked by `worker-src` (already documented for the canvas worker in
  `docs/review/replay-canvas.md`, where it silently loses replay). The worker must be optional, with an inline fallback
  and an option for a self-hosted worker URL (Sentry's `workerUrl` pattern).
- Without any worker, the native `CompressionStream` already runs the compression off the JS thread: **22-37 ms wall
  vs 55-101 ms** for fflate, async. It is the cheapest single change for the report path. Fall back to fflate where it
  is missing (Safari < 16.4).

Also, independent of workers:
- The envelope's second `JSON.stringify` of an already-serialized string (escaping every quote, +16-18 % size) can go:
  store `serialized` as is and frame it.
- The zip's second deflate of an already-gzipped `replay.bin` can be `store`.

### 6.1 Outcome of #482 (measured, 2026-12-23)

`bench:encode-worker` (`packages/instrumentation-tests/bench/encode-worker`, one seeded 8.5 MB event, headless, median of runs; `--parts` prints the capture-path pieces: the stringify, the ASCII scan, the UTF-8 encode, the post). The capture-path comparison itself (IndexedDB commit with and without a prototype worker, recorded in the comment on #482) came from a prototype that is not kept in the tree.

- **Capture path: no worker.** After the framed record (no envelope re-stringify), framing costs about 7.5 ms on Chromium and 2 ms on Firefox. The
  worker saves only the UTF-8 encode, because `appendEntry` must return the exact UTF-8 length synchronously for the capture store's size cap and
  the cheapest exact scan (an ASCII test of the string, 6.8 ms) costs as much as the encode (6.7 ms); counting `s.length` instead would undercount
  non-ASCII text up to 3x. The commit lands 7-26 ms later (a wider durability window) and Firefox got slower (2 ms to 8 ms).
- **Report path: worker.** The stream encoder's gzip is the main-thread cost worth moving (table in the PR / `bench:encode-worker`). What stays on the
  main thread is the stringify of the parsed event.

## 7. Prior art (public source, pinned commits)

| recorder | snapshot yields? | huge mutation batch | mask decision | worker |
|---|---|---|---|---|
| rrweb upstream (`8a0c07d6`) | no | no limit; `sampling` has no mutation option (#1694 closed; #1933, #1873 open) | inherited in snapshot recursion; `closest()` per add in mutations | none (canvas only) |
| Sentry replay (`e50a34e2`, getsentry/rrweb `05ac4edc`) | no | `mutationLimit` 10,000 records → **stops recording**; `mutationBreadcrumbLimit` 750; fork hook `onMutation` can drop or trim a batch before serialization | as upstream | stringify on main, string posted; fflate deflate in worker; 20M-char buffer cap |
| PostHog (`9645be09`) | no (but stylesheet inlining budgeted and finished in idle slices; `maxDepth` 50/100) | per-node attribute token bucket (100, +10/s), after serialization; opt-in byte budget drops the event and schedules a resync snapshot (≤ 1 per 5 min) | as upstream | `CompressionStream` with fflate fallback, no worker |
| Datadog RUM (`0cbd81fb`) | no | records buffered, flushed via `requestIdleCallback` (timeout 100 ms) + 16 ms throttle; flush reads the live DOM, nested adds | **inherited privacy level**; mutation roots via a per-batch `Map` cache | stringify on main, string posted; fflate in worker |
| Clarity (`90dcebe6`) | **yes**: 30 ms task budget, `requestIdleCallback` yield, observer started before discovery, mutations queued and applied after | `throttleDom`: after 10 repeats per key outside 3 s of user activity, keep only the latest | inherited from parent | none needed (time-sliced) |
| OpenReplay (`d4c06ae7`) | no | per-node 30 ms throttle of text/CSS | inherited from parent | objects posted; binary encoding + `CompressionStream` in worker |
| Highlight (`61b22877`) | no | none | as upstream | objects posted; stringify + fflate in worker |
| LogRocket, FullStory | no public detail ("circuit breakers" in LogRocket docs, unverified) | | | |

What this research borrows: the inheritance with a per-pass cache (Datadog, Clarity, OpenReplay), the
storm-to-snapshot resync (PostHog's resync, but on the cheap side of serialization, before the batch is serialized,
which none of them do), deferred flushing on the live DOM (Datadog), stringify-once-post-the-string (Sentry, Datadog;
measured above as the cheaper direction), `CompressionStream` (PostHog, OpenReplay), and, last, Clarity's time-sliced
snapshot. Sentry's "stop recording past a limit" is rejected: the replay is the product.

## Ranked optimizations

Impact is measured on this page unless marked estimated. Privacy column: whether the change touches what is masked.

| # | change | where | impact | risk | privacy |
|---|---|---|---|---|---|
| 1 | V1 + V2 + V3 + V4 serializer changes | fork (#473) | snapshot −27 %, batch −22 %, `matches` −80 %, later stringify −17-27 % | low: output byte-identical; needs the cached-vs-uncached property test | touches the mask decision; proof = equivalence test incl. shadow roots (P5c) |
| 2 | `CompressionStream` for `replay.bin`, fflate fallback; zip `store` for the already-gzipped entry | SDK | report path −55-100 ms per big event (async instead) | low | none |
| 3 | drop the envelope's second stringify (and encode the record once) | SDK | ~10-20 ms per big event on the capture path | low (storage format: keep a reader for old records) | none |
| 4 | storm switch: batch > ~50 % of mirror → one fresh checkout, rate-limited | fork + SDK option | batch −35 % time with #1, −32 % bytes; bounds the worst case to one snapshot | medium: threshold tuning, interaction with the byte-cap reset | none (same serializer); add a leak test for the storm path |
| 5 | coalesce mutation emits while in a storm (window ~100-200 ms) | fork | re-render storms −72 % time, −92 % bytes; nothing for scroll | medium: replay timing granularity during storms only | none (masking at emit time, as today) |
| 6 | encode/store/compress in a worker (post the string) | SDK | ~20-35 ms per big event off the capture path, plus compression | medium: CSP fallback, worker lifecycle, crash persistence ordering | none (data already masked) |
| 7 | IDB pending-bytes cap: an oversized record is unsheddable until it lands, or split, or bounded before it is queued | SDK | durability, not jank | low | none |
| 8 | defer blocked-placeholder sizes to an attribute mutation after the next frame | fork | moves ~90 ms of forced layout out of the recorder's task on a fresh batch (estimated from the layout-first runs) | medium: placeholder unsized for one frame | none |
| 9 | time-sliced `emit` for big batches | fork | caps a batch's task at ~50 ms (estimated) | medium-high | marks added mid-pass are not applied to text already serialized: needs a re-mask or restart rule (section 3) and tests |
| 10 | time-sliced full snapshot (Clarity-style) with the moved-node rule | fork | caps a snapshot's task at ~50 ms (estimated) | **high**: consistency protocol, deadline fallback | as #9 |
| 11 | longer default `checkoutEveryNms` on large pages (or adaptive to snapshot cost) | SDK | removes a ~250 ms hit every 30 s on this page | low-medium: longer replay prefix after eviction | none |

With 1-4 the 500-row batch goes from one ~300 ms task (+ ~75 ms SDK) to ~125 ms of recorder work (+ ~30 ms SDK) plus
the page's own layout. Getting every task under 50 ms needs #9/#10.

## Follow-up issues

1. #473 (exists): implement #1 (V1-V4) in the fork with the cached-vs-uncached equivalence property test, then
   rebuild `vendor/rrweb-record` and re-pin. The prototype is `rrweb-fork-variants.patch`.
2. #479: `CompressionStream` for the replay encoder, `store` for already-compressed zip entries (#2).
3. #480: single-stringify storage envelope, and the IndexedDB pending-cap fix for oversized records (#3, #7).
4. #481: storm switch with relative threshold and rate limit, plus storm-time coalescing, with benchmark scenarios
   (#4, #5).
5. #482: optional encode/store worker that is posted the serialized string, CSP fallback, self-hostable URL (#6).
6. #483: deferred placeholder sizes (#8), and the `genAdds` unblock mismatch (fidelity).
7. #484: after 1-5 have landed and been measured, time-sliced `emit`, then time-sliced snapshot (#9, #10), with the
   consistency rules of section 3.
8. #485: checkout cadence adaptive to measured snapshot cost (#11).

## Caveats

- One synthetic page (#472), shallow (average depth ~12). Real Angular pages are deeper, and `nodes × depth` makes V2
  matter MORE there. No CSS, so layout costs are lower than real.
- Fast machine. Hosted CI and low-end devices are 3-6x slower in absolute ms. The ratios are what transfers.
- The downstream costs were timed on dumped events in isolation, not with the real aggregator wired to the real
  recorder; the sum is an estimate of the end-to-end cost.
- The variants were tested on this page and by the fork's jsdom suites only. The browser suites and the SDK's
  masking fuzz tests have to run on the real implementation (#473).

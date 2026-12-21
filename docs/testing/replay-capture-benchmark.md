# Replay capture benchmark

Baseline for the main-thread cost of rrweb DOM capture on a very large DOM (issue #472, split from #467). It exists so
that fork-side work on the engine (cheaper masking checks, chunked or yielding snapshots, fewer checkouts) has numbers
to be measured against.

## Run it

```
pnpm --filter @bugsee/instrumentation-tests bench:replay                 # 10 runs, all three modes
pnpm --filter @bugsee/instrumentation-tests bench:replay --runs 20 --mode raw --json out.json
```

Prerequisite: Playwright's Chromium (`pnpm --filter @bugsee/instrumentation-tests exec playwright install chromium`).

Opt-in: it is not part of `pnpm test` or `pnpm test:e2e`, and it never fails on a timing. It fails only when a run is
invalid (a per-row text marker reached the emitted events, the unmasked control paragraph was not recorded, the
mutation events did not add exactly 500 `tr.bs-table-data-row` nodes, or the provider reported an error; `validate.ts`). On GitHub it can be started by hand: Actions, "Replay capture benchmark
(on demand)" (`.github/workflows/bench-replay.yml`); it posts the tables to the job summary and uploads the JSON.
Headless Chromium only (Playwright), launched with `headless: true`.

Files, all under `packages/instrumentation-tests/bench/replay-capture/`:

| File | Role |
|---|---|
| `synthetic-dom.ts` | Deterministic generator of the table in #467 (500 `tr.bs-table-data-row`, about 107 elements each). Every row carries a per-row secret marker. |
| `page.ts` | In-page script: real rrweb record bundle + real `resolveReplayMaskingOptions({})` (SDK defaults), measures the phases. |
| `run.mts` | Runner: bundles the page script, runs N fresh pages per mode, validates, prints median / p95. |
| `stats.ts` | min / median / nearest-rank p95 / max. |
| `validate.ts` | Run validity gate (masking leak, control, exact row count, recorder errors). |

The pure parts (`synthetic-dom.ts`, `stats.ts`, `validate.ts`) are unit tested (`test/replay-bench.test.ts`, in the coverage gate).

## What is measured

Three modes, all with the SDK default masking (all text masked, all inputs masked, media blocked; canvas, cross-origin
iframe recording off; the page has no shadow roots or canvas):

- `provider`: the SDK's `createReplayCaptureProvider` as it ships: the blocked-iframe guard, the URL-scrubbing walk over every event (`scrubEventUrls`), the entry plumbing, and the recorder's performance options (`RECORDER_PERFORMANCE`: mutation storms, sliced snapshot, sliced mutation emit with large batches after the frame, moves in place; fork P9, P11, P12, P15, P16), so a phase's work can span several tasks.
- `baseline`: the same provider with `performance: false`: rrweb's synchronous behavior, every phase one piece of work.
- `raw`: rrweb `record()` called directly: engine plus masking selectors, no performance options.

Each run uses a fresh page in a fresh browser context (cold heap); runs are executed sequentially. The three phases run
in order on that one page with the one live recorder, so only `start` begins cold:

1. `start`: the opening full snapshot taken when the recorder starts.
2. `checkout`: an explicit `record.takeFullSnapshot(true)` of the same DOM (what the periodic `checkoutEveryNms` checkout does;
   `restartReplay` is `recorder.checkout()`, a halt plus a new `record()`, which the `start` phase measures instead).
3. `mutation batch`: the table is emptied (not measured), then all 500 rows are inserted with a single
   `appendChild(fragment)`; the metric is the time from the end of the insert to the moment the recorder emitted the
   last event carrying it (the MutationObserver callback: `processMutations`, serialization, emit; sliced, the last
   part; for a mutation storm, the checkout that replaced the batch, whose rows the validity check counts instead).

Metrics: "done after" ms (`performance.now()` from the start of the work to its last event: the main-thread time when
the work is one task, the latency when it is sliced), the sum and the longest of the Long Tasks (PerformanceObserver
`longtask`, 50 ms or more) that overlap the phase, and the JSON length of the emitted events (UTF-16 units, equal to bytes for the ASCII output here; the tables say KB). The long-task figure includes the harness's
own few milliseconds around the work (for the mutation batch, also the page's `appendChild`, about 4 to 15 ms, it varies; that is excluded from the main-thread figure), so it runs
a little above the main-thread figure; compare like with like.

Not measured: serialization to the bundle encoder, upload, GC pressure beyond what shows in the timing, and the
`Element.prototype.matches` call counts (use a Chrome Performance profile for that; the page can be opened from
`buildPage(500)`).

## Baseline (2026-12-18, before P8; `provider` here is today's `baseline` mode)

Machine: Apple M4 Pro, 14 cores, 64 GB, macOS (darwin 27.3.0 arm64), Node 26.13.0, Chromium 159.0.8154.6 headless
(Playwright 1.65). 20 runs per mode. Page: 500 rows, 53,508 elements, 68,012 DOM nodes (elements plus text).
Times in ms, median / p95.

`provider`:

| phase | main-thread | long task | long tasks | emitted KB | events |
|---|---|---|---|---|---|
| start (cold first snapshot) | 210.3 / 232.0 | 210.5 / 232.0 | 1 | 5,729 | 2 |
| checkout (full snapshot) | 211.8 / 224.5 | 211.5 / 224.0 | 1 | 5,729 | 2 |
| mutation batch (500 rows) | 301.5 / 345.1 | 312.5 / 350.0 | 1 | 8,542 | 1 |

`raw`:

| phase | main-thread | long task | long tasks | emitted KB | events |
|---|---|---|---|---|---|
| start (cold first snapshot) | 190.3 / 207.4 | 190.0 / 207.0 | 1 | 5,729 | 2 |
| checkout (full snapshot) | 178.2 / 191.1 | 177.5 / 191.0 | 1 | 5,729 | 2 |
| mutation batch (500 rows) | 294.1 / 318.0 | 301.0 / 322.0 | 1 | 8,542 | 1 |

Reading it: each phase is one uninterrupted long task of 0.2 to 0.35 s on a fast machine, in line with the 0.5 s seen in
the #467 profile on a dev build. The provider adds roughly 10 to 20 percent over raw on the snapshot phases (the extra URL-scrubbing walk
and guard; about 2 percent, within noise, on the mutation batch). The mutation batch emits more bytes than the full snapshot (8.5 vs 5.7 MB) for the same
500 rows (the snapshot's JSON is also the full page; the cause of the difference was not investigated here, it is worth a
look on the fork side).

Run-to-run noise on this machine is about 5 to 15 percent (p95 / median); do not read a smaller difference as a change.
Compare before/after on the same machine, same Chromium, quiet system, same `--runs`.

Follow-up: the research for #477 (per-phase CPU profiles, selector call counts, byte breakdown, SDK downstream costs,
fork variants) is in `docs/research/dom-capture-cost/README.md`. Its probes are in `bench/replay-capture/research/`.

## With P13 to P16 (2026-12-20)

Same machine and Chromium, 20 runs per mode, fork `main` `77d2d53a` (P13 to P16; `RECORDER_PERFORMANCE` adds
`sliceMutations.afterFrameMinNodes: 50` and `moveInPlace`).

| phase | `provider` longest task | `provider` done after | `baseline` longest task (= done after, about) | `raw` longest task |
|---|---|---|---|---|
| start (cold first snapshot) | none of 50 ms or more | 155.1 | 150.0 (was 149.0) | 135.5 (was 133.0) |
| checkout (full snapshot) | none of 50 ms or more | 130.7 | 123.5 (was 134.5) | 115.0 (was 127.0) |
| mutation batch (500 rows) | 99.5 (one; was 105.0) | 221.2 | 321.5 (was 314.0) | 311.5 (was 305.5) |

Medians, ms; p95s within 5 % of them. Emitted bytes unchanged (5,729 KB per snapshot; the batch 5,775 KB as a storm
checkout in 20 of 20 runs, 8,542 KB as mutations).

Reading it:
- P14: a checkout reads scroll offsets only of elements that scrolled, so where it is one task (`baseline`, `raw`) it
  is about 10 % shorter; the first snapshot reads every element, as before.
- The 500-row batch is still a storm (a checkout, taken at once), so neither P15 (a large batch serialized after the
  frame) nor P16 (moves) shows here: this page has no phase that moves rows. The fork measured both on this page with
  its audit harness: sorting 500 rows is 75 KB of mutations instead of a 5.9 MB checkout (P16), and one 50-row batch
  takes 9 ms instead of 59 ms of the task that made it (P15; the layout it forced moves to the frame, so the total is unchanged) (bugsee/rrweb `BUGSEE_PORT.md`).

## With the recorder performance options (2026-12-19)

Same machine and Chromium as the baseline below, 20 runs per mode, fork `main` `7a3eae44` (P8 to P12). The `baseline`
and `raw` modes already include P8 (cheaper text-mask decisions), hence faster than the 2026-12-18 numbers.

| phase | `provider` longest task | `provider` done after | `baseline` longest task (= done after, about) | `raw` longest task |
|---|---|---|---|---|
| start (cold first snapshot) | none of 50 ms or more | 146.8 | 149.0 | 133.0 |
| checkout (full snapshot) | none of 50 ms or more | 133.3 | 134.5 | 127.0 |
| mutation batch (500 rows) | 105.0 (one) | 230.7 | 314.0 | 305.5 |

Medians, ms; p95s within 5 % of them. Emitted: 5,729 KB per snapshot in every mode; the batch 5,775 KB as a storm
checkout (`provider`, 20 of 20 runs) against 8,542 KB as mutations.

Reading it:
- The snapshots no longer block: the same work (about the same time to done) in slices of 30 ms.
- The 500-row batch makes 68k of the page's 68k nodes new, so with `mutationStorm` it is recorded as a checkout (sliced
  too). Its one long task is the insert's own task: the page's `appendChild` (13 ms), the callback's walk, and the
  checkout's first slice, which reads `scrollLeft`/`scrollTop` and so forces the browser to lay the 500 new rows out
  there (about 70 ms, measured by forcing layout in the insert instead: the recorder's part then drops to about 35 ms).
  In `baseline` that layout is not in the long task: the browser does it in the frame after, where the Long Tasks API
  does not report it. So the page is blocked about 105 ms instead of about 380 ms (314 plus the layout).
- This page does not show the sliced mutation emit (P12), because its batch is a storm. The fork measured it on a
  table page with 5,000 rows kept: inserting 3,000 rows, one 93 ms task becomes none of 50 ms or more; inserting
  10,000, one 253 ms task becomes a longest of 55 ms (bugsee/rrweb `BUGSEE_PORT.md`, P12).

## Checkout cadence (#485)

```
pnpm --filter @bugsee/instrumentation-tests bench:replay --cadence [--cadence-seconds 125]
```

Real-time (default 125 s per cell, so about 9 minutes in all): the provider with the cadence launch derives for the default 60 s window
(base 30 s, adaptive ceiling 60 s), a page changing one attribute per second, static versus adaptive, on the 500-row page and on a 5-row page.
Snapshot ms is Meta to FullSnapshot at the sink (serialization, masking, SDK work). Measured 2026-12-18, same machine as above, one run per cell:

| page | cadence | snapshots | gaps s | snapshot ms each | total snapshot ms |
|---|---|---|---|---|---|
| large, 53,508 elements | static | 5 | 30.2, 31.1, 31.0, 31.0 | 202, 205, 222, 210, 217 | 1,056 |
| large, 53,508 elements | adaptive | 3 | 60.3, 58.1 | 211, 190, 241 | 642 |
| small, 543 elements | static | 5 | 30.0 x4 | 8.9, 3.6, 3.4, 2.6, 2.3 | 20.8 |
| small, 543 elements | adaptive | 5 | 30.0 x4 | 8.9, 3.2, 3.3, 2.3, 2.3 | 20.0 |

The large page pays 2 fewer ~200 ms tasks per 125 s (-40 % snapshot time); the small page is unchanged.

## Caveats

- Absolute numbers are machine dependent; the workflow's hosted runners are slower and noisier. There is deliberately no
  threshold. If a relative budget is wanted later, compare two runs of the same runner class in one job.
- The synthetic DOM follows the structure in #467 but is not the real viewer page: no layout-affecting CSS, so
  `getComputedStyle`/layout costs the real page pays are absent.
- The page is served with `setContent`, so the first snapshot also pays cold-parse effects that a long-lived page would not;
  `checkout` (taken after the page settled) is the better estimate of a steady-state snapshot.

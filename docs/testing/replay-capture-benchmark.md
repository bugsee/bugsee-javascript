# Replay capture benchmark

Baseline for the main-thread cost of rrweb DOM capture on a very large DOM (issue #472, split from #467). It exists so
that fork-side work on the engine (cheaper masking checks, chunked or yielding snapshots, fewer checkouts) has numbers
to be measured against.

## Run it

```
pnpm --filter @bugsee/instrumentation-tests bench:replay                 # 10 runs, both modes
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

Two modes, both with the SDK default masking (all text masked, all inputs masked, media blocked; canvas, cross-origin
iframe recording off; the page has no shadow roots or canvas):

- `raw`: rrweb `record()` called directly: engine plus masking selectors.
- `provider`: the SDK's `createReplayCaptureProvider`: the same plus the blocked-iframe guard, the URL-scrubbing walk over every event (`scrubEventUrls`) and the entry plumbing.

Each run uses a fresh page in a fresh browser context (cold heap); runs are executed sequentially. The three phases run
in order on that one page with the one live recorder, so only `start` begins cold:

1. `start`: the opening full snapshot taken when the recorder starts.
2. `checkout`: an explicit `record.takeFullSnapshot(true)` of the same DOM (what the periodic `checkoutEveryNms` checkout does;
   `restartReplay` is `recorder.checkout()`, a halt plus a new `record()`, which the `start` phase measures instead).
3. `mutation batch`: the table is emptied (not measured), then all 500 rows are inserted with a single
   `appendChild(fragment)`; the metric is the time from the end of the insert to the moment the recorder emitted the
   resulting mutation event (the MutationObserver callback: `processMutations`, serialization, emit).

Metrics: main-thread ms (`performance.now()` around the synchronous work), the sum of the Long Tasks (PerformanceObserver
`longtask`) that overlap the phase, and the JSON length of the emitted events (UTF-16 units, equal to bytes for the ASCII output here; the tables say KB). The long-task figure includes the harness's
own few milliseconds around the work (for the mutation batch, also the page's `appendChild`, about 4 to 15 ms, it varies; that is excluded from the main-thread figure), so it runs
a little above the main-thread figure; compare like with like.

Not measured: serialization to the bundle encoder, upload, GC pressure beyond what shows in the timing, and the
`Element.prototype.matches` call counts (use a Chrome Performance profile for that; the page can be opened from
`buildPage(500)`).

## Baseline (2026-12-18)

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

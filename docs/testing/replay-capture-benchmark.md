# Replay capture benchmark

Baseline for the main-thread cost of rrweb DOM capture on a very large DOM (issue #472, split from #467). It exists so
that fork-side work on the engine (cheaper masking checks, chunked or yielding snapshots, fewer checkouts) has numbers
to be measured against.

## Run it

```
pnpm --filter @bugsee/instrumentation-tests bench:replay                 # 10 runs, both modes
pnpm --filter @bugsee/instrumentation-tests bench:replay --runs 20 --mode raw --json out.json
```

Opt-in: it is not part of `pnpm test` or `pnpm test:e2e`, and it never fails on a timing. It fails only when a run is
invalid (a per-row text marker reached the emitted events, the unmasked control paragraph was not recorded, or the
mutation event did not report all 500 rows). On GitHub it can be started by hand: Actions, "Replay capture benchmark
(on demand)" (`.github/workflows/bench-replay.yml`); it posts the tables to the job summary and uploads the JSON.
Headless Chromium only (Playwright), launched with `headless: true`.

Files, all under `packages/instrumentation-tests/bench/replay-capture/`:

| File | Role |
|---|---|
| `synthetic-dom.ts` | Deterministic generator of the table in #467 (500 `tr.bs-table-data-row`, about 107 elements each). Every row carries a per-row secret marker. |
| `page.ts` | In-page script: real rrweb record bundle + real `resolveReplayMaskingOptions({})` (SDK defaults), measures the phases. |
| `run.mts` | Runner: bundles the page script, runs N fresh pages per mode, validates, prints median / p95. |
| `stats.ts` | min / median / nearest-rank p95 / max. |

The pure parts (`synthetic-dom.ts`, `stats.ts`) are unit tested (`test/replay-bench.test.ts`, in the coverage gate).

## What is measured

Two modes, both with the SDK default masking (all text masked, all inputs masked, media blocked; canvas, cross-origin
iframe and shadow DOM recording off):

- `raw`: rrweb `record()` called directly: engine plus masking selectors.
- `provider`: the SDK's `createReplayCaptureProvider`: the same plus the blocked-iframe guard and entry plumbing.

Three phases per run, each on a fresh page in a fresh browser context (cold heap), runs executed sequentially:

1. `start`: the opening full snapshot taken when the recorder starts.
2. `checkout`: an explicit `record.takeFullSnapshot(true)` of the same DOM (what `restartReplay` / the periodic
   checkout does).
3. `mutation batch`: the table is emptied (not measured), then all 500 rows are inserted with a single
   `appendChild(fragment)`; the metric is the time from the end of the insert to the moment the recorder emitted the
   resulting mutation event (the MutationObserver callback: `processMutations`, serialization, emit).

Metrics: main-thread ms (`performance.now()` around the synchronous work), the sum of the Long Tasks (PerformanceObserver
`longtask`) that overlap the phase, and the JSON size of the emitted events. The long-task figure includes the harness's
own few milliseconds around the work (for the mutation batch, also the page's `appendChild`, about 3 ms), so it runs a
little above the main-thread figure; compare like with like.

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
| start (cold first snapshot) | 216.5 / 246.7 | 216.0 / 247.0 | 1 | 5,729 | 2 |
| checkout (full snapshot) | 214.3 / 237.9 | 214.0 / 238.0 | 1 | 5,729 | 2 |
| mutation batch (500 rows) | 313.8 / 349.3 | 336.0 / 373.0 | 1 | 8,542 | 1 |

`raw`:

| phase | main-thread | long task | long tasks | emitted KB | events |
|---|---|---|---|---|---|
| start (cold first snapshot) | 210.1 / 227.7 | 210.0 / 227.0 | 1 | 5,729 | 2 |
| checkout (full snapshot) | 191.8 / 210.5 | 191.5 / 210.0 | 1 | 5,729 | 2 |
| mutation batch (500 rows) | 326.3 / 350.9 | 349.0 / 374.0 | 1 | 8,542 | 1 |

Reading it: each phase is one uninterrupted long task of 0.2 to 0.35 s on a fast machine, in line with the 0.5 s seen in
the #467 profile on a dev build. The provider adds roughly 10 percent over raw on the snapshot phases (within run-to-run
spread for the mutation batch). The mutation batch emits more bytes than the full snapshot (8.5 vs 5.7 MB) for the same
500 rows (the snapshot's JSON is also the full page; the cause of the difference was not investigated here, it is worth a
look on the fork side).

Run-to-run noise on this machine is about 5 to 10 percent (p95 / median); do not read a smaller difference as a change.
Compare before/after on the same machine, same Chromium, quiet system, same `--runs`.

## Caveats

- Absolute numbers are machine dependent; the workflow's hosted runners are slower and noisier. There is deliberately no
  threshold. If a relative budget is wanted later, compare two runs of the same runner class in one job.
- The synthetic DOM follows the structure in #467 but is not the real viewer page: no layout-affecting CSS, so
  `getComputedStyle`/layout costs the real page pays are absent.
- The page is served with `setContent`, so the first snapshot also pays cold-parse effects that a long-lived page would not;
  `checkout` (taken after the page settled) is the better estimate of a steady-state snapshot.

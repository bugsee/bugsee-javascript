---
'@bugsee/browser': minor
'@bugsee/capture': patch
'@bugsee/electron': patch
'@bugsee/protocol': minor
---

The browser no longer writes `thermal_state`: the Compute Pressure API's state folds CPU load with thermal throttling, so it is now the separate opt-in `cpu_pressure` trace (`nominal` / `fair` / `serious` / `critical`), enabled with the new `captureCpuPressure: true` launch option (browser and Electron renderer, Chromium 125+ desktop; off by default). `thermal_state` is Electron main on macOS only again.

---
'@bugsee/browser': patch
---

`launch(token, { window })` now builds the Resource Timing source from the injected window's own `PerformanceObserver`, `performance` and timers instead of the host document's. A window without them gets no sub-resource rows (it never borrows the host's); a throwing getter on it costs only those rows and is reported through `onError`.

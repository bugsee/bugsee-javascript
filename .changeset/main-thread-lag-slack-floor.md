---
'@bugsee/trackers': patch
'@bugsee/browser': patch
---

The browser `main_thread_lag_ms` trace is now calibrated against per-page timer slack. WebKit on iOS coalesces timers, so an idle iOS Safari page used to read a constant ~20 ms lag (Chromium read ~0); it now reads ~0. Each visible run subtracts the minimum overshoot of the previous 30 sampled ticks (capped at 50 ms) and rounds to 0.1 ms; the first 5 sampled readings of a run are raw (no floor is trusted on fewer samples). A real block still reads its drift. Behaviour change to be aware of: the value is no longer raw timer drift, so steady per-tick lateness below 50 ms now reads ~0 on any engine, and thresholds compared across SDK versions are not like for like.

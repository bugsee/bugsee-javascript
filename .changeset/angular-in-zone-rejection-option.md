---
'@bugsee/angular': patch
---

An unhandled promise rejection inside NgZone (zone.js's `Uncaught (in promise)` wrapper reaching `ErrorHandler`) is now reported as an `unhandledrejection`, so the `reportUnhandledRejectionsAsHandled` launch option applies to it. In-zone sync errors stay `angular.error_handler` (unhandled).

Limit: with zone.js 0.14.2+ in its default raw mode the in-NgZone rejection reaches `ErrorHandler` as the bare reason, indistinguishable from a thrown error, so it stays `angular.error_handler` and the option does not apply. Apps can set `__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION = false` before zone.js loads to opt in (this changes what their own `ErrorHandler` receives, and a non-Error reason outside the zone may then be reported twice on Chromium and WebKit). Documented in the package README.

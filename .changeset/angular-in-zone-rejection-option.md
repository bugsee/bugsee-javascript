---
'@bugsee/angular': patch
---

An unhandled promise rejection inside NgZone (zone.js's `Uncaught (in promise)` wrapper reaching `ErrorHandler`) is now reported as an `unhandledrejection`, so the `reportUnhandledRejectionsAsHandled` launch option applies to it. In-zone sync errors stay `angular.error_handler` (unhandled).

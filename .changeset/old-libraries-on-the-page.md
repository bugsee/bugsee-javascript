---
'@bugsee/util': patch
'@bugsee/protocol': patch
'@bugsee/opentelemetry': patch
'@bugsee/core': patch
'@bugsee/capture': patch
'@bugsee/webview': patch
'@bugsee/browser': patch
'@bugsee/browser-utils': patch
'@bugsee/replay': patch
'@bugsee/performance': patch
---

A request or response body that cannot be redacted is now dropped instead of sent as it was (JSON nested too deep to walk, a sensitive object or list in unparseable JSON, a string that never ends). Pages that run an old Prototype.js or MooTools: page errors are reported again (Prototype 1.5.0 and 1.6.0.3 lost the whole report), captured data arrives with its own types, and the masking of bodies, replay URLs and SQL literals no longer lets a value through.

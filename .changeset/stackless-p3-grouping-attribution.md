---
'@bugsee/core': patch
'@bugsee/browser': patch
'@bugsee/capture': patch
'@bugsee/replay': patch
'@bugsee/trackers': patch
'@bugsee/node': patch
'@bugsee/bun': patch
'@bugsee/vercel-edge': patch
---

Stackless errors are located and grouped more reliably, and the SDK's own frames are never the application's:
- A value with no `cause`, or a primitive one, no longer borrows the call site of an unrelated `reject(undefined)` / `reject('timeout')`: the rejection hook follows only an object `cause`. It records the call site of every stackless rejection (the per-minute cap and its `maxCapturesPerMinute` option are removed from the hook), so one site always groups as one issue.
- The crash frame `trace` is stable across loads and installs (no query, fragment, blob UUID or extension UUID).
- Firefox and JavaScriptCore location fields locate a frameless engine error.
- Every report has a non-empty summary. A thrown object is named by its own identifier-shaped `name`, else by its class. A cause link with no frames carries a marker frame.
- The SDK's own wrapper frames and engine-native frames are never the application's frame: the fetch, XHR, WebSocket, EventSource, sendBeacon and WebTransport interceptors, the rejection hook and its statics, History, console, node:http and `Bun.serve` register their wrapper frames (`markSdkWrapper` / `markSdkPatch`, internal), and bundler-flattened SDK file names are recognised.
- `@bugsee/replay`: rrweb's patches on DOM and CSSOM methods are probed once recording is live, and are never the user's frame.
- `@bugsee/trackers`: `InterceptorBase.silently` mutes an interceptor's events for an SDK self-probe through its own wrapper.
- Core registries (SDK frame locations, probes, the display-only context, the stack app root) are shared by every copy of core in the process.

These issue populations get a new signature once (design `async-origin-capture.md` §15, (a) to (m)).

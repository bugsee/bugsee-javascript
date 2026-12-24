---
'@bugsee/util': patch
'@bugsee/nestjs': patch
'@bugsee/sveltekit': patch
'@bugsee/svelte': patch
---

`BugseeExceptionCaptured` (Nest) now uses the shared `settleThenReport` helper, with no change in what it reports. The helper itself now hands the framework the app's value or rejection when the app's handler returns a non-chaining thenable (one whose `then` returns nothing), instead of `undefined`. The SvelteKit and Svelte `handleErrorWithBugsee` read the original error and the expected-status (<500) decision before running the app's own `handleError`, so a handler that replaces `input.error` or rewrites the status cannot change what is reported (the error object itself is held by reference, not copied).

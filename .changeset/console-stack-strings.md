---
'@bugsee/capture': patch
'@bugsee/util': patch
---

The console capture now scrubs stack TRACES passed as plain strings or nested in logged objects, with the same bounded scrubber a logged `Error` already gets (`data:` bodies, URL credentials and query secrets in frame locations). A string is scrubbed only when it is stack-shaped (a V8 `    at ...` frame line, a SpiderMonkey/JavaScriptCore `fn@url:line:col` frame, or the first line of a `data:` frame, including Bun's `data:,`); every other string, with or without a URL, is left exactly as written. Stack-shaped string values inside an object (`{ stack }`) are scrubbed too, and a real `Error` nested in an object (`{ err }`) is now logged as its scrubbed stack instead of `{}` (its own enumerable extras such as `code` are not printed beside it).

Behaviour change: a console string longer than the scrubber's 1 MiB input bound is now ALWAYS passed through the bounded scrubber, which is fail-closed, so such a string is cut at that bound (the detector reads only that far and cannot vouch for what lies past it). Ordinary text over 1 MiB is affected too.

`jsonSafeStringify` gains an optional third argument, `mapValue`, which rewrites each visited value before it is serialized.

---
'@bugsee/util': patch
---

On a page where a library replaced a built-in before the SDK loaded, the SDK's own `Array.from`, `Object.keys`, `Object.values` and bound calls are now much faster, and its `Array.from` follows the built-in's handling of `length` and of an iterator that is not a function. Other pages are not affected.

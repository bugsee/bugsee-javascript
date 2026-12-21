---
'@bugsee/capture': minor
'@bugsee/node': minor
'@bugsee/bugsee': minor
---

`tracePropagationTargets` accepts a `URLPattern` instance or a `URLPatternInit` dictionary (for example `{ hostname: '{*.}?internal.example', pathname: '/api/*' }`) alongside strings and RegExps, which keep their exact semantics. Patterns are matched natively against the absolute URL (a protocol-relative `//host/x` request matches only string and RegExp targets); the SDK never polyfills `URLPattern`. Where the platform has no `URLPattern` (Node before 24, older Safari) an init dictionary is ignored and reported, so nothing is propagated to it. An unknown key, a non-string member (including an unset `undefined` or an empty string) or an empty dictionary is rejected (as is a `URLPattern` instance whose every component is `*`, such as `new URLPattern()`, or one with a wildcard host, scheme and path with an empty component such as `{ port: "" }`; init dictionaries are checked after compiling) rather than becoming a match-everything pattern. `PropagationTarget` is exported from `@bugsee/node` and `@bugsee/bugsee`.

---
'@bugsee/capture': minor
'@bugsee/node': minor
'@bugsee/bugsee': minor
---

`tracePropagationTargets` accepts a `URLPattern` instance or a `URLPatternInit` dictionary (for example `{ hostname: '{*.}?internal.example', pathname: '/api/*' }`) alongside strings and RegExps, which keep their exact semantics. Patterns are matched natively against the absolute URL; the SDK never polyfills `URLPattern`. Where the platform has no `URLPattern` (Node before 24, older Safari) an init dictionary is ignored and reported, so nothing is propagated to it. An unknown key, a non-string member (including an unset `undefined` or an empty string) or an empty dictionary is rejected rather than becoming a match-everything pattern. A pattern (instance, or an init dictionary after compiling) that accepts an arbitrary unrelated scheme, host and path (`new URLPattern()`, `{ pathname: "/*/*" }`, `{ port: '' }`, `{ pathname: '/*' }`, `{ hostname: '*?' }`, a scheme-only `{ protocol: 'https' }`, ...) is rejected and reported too: the check asks the pattern itself rather than comparing text. A pattern with a wildcard host but a named path such as `{ pathname: '/api/*' }` is kept and propagates to ANY host serving that path, so name your hosts. A protocol-relative `//host/x` request matches only string and RegExp targets. `PropagationTarget` is exported from `@bugsee/node` and `@bugsee/bugsee`.

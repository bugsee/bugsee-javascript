---
'@bugsee/babel-plugin-component-annotate': patch
---

Supports Babel 8: the `@babel/core` peer range is now `^7 || ^8`. The plugin's runtime is unchanged (it never imports `@babel/*`; it only uses the `types` Babel passes in), so Babel 7 users are unaffected. The emitted declaration no longer names Babel's plugin type (`PluginObj` in Babel 7, `PluginObject` in Babel 8) and returns a structural `{ name, visitor: Visitor }` instead, so it type-checks against either major's typings. The test suite now runs against both majors.

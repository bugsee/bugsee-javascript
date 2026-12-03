---
'@bugsee/babel-plugin-component-annotate': patch
---

Compiles against `@babel/core` 8 (its typings renamed `PluginObj` to `PluginObject`) and declares `@babel/core` `^7 || ^8` as a peer. The plugin's runtime behaviour is unchanged. TypeScript consumers still on Babel 7's `@types/babel__core` need `skipLibCheck` for the emitted declaration, which now names `PluginObject`.

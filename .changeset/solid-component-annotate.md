---
'@bugsee/babel-plugin-component-annotate': patch
---

The plugin now works in a Solid build. `babel-preset-solid` compiles each root JSX element into a `template()` string the moment it is entered, before the plugin's per-element visitor saw any child, so nothing was annotated. The plugin now stamps the whole JSX tree when its root is entered. List it before `babel-preset-solid` (in vite-plugin-solid, `babel.plugins`); React and Preact output is unchanged.

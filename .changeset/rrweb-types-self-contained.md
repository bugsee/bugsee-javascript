---
'@bugsee/rrweb': patch
---

Stop shipping `@types/css-font-loading-module` transitively. `rrweb` and `@rrweb/types` are now build-only: their types are inlined into `dist/index.d.ts`, which no longer collides with `lib.dom` under `skipLibCheck: false` (TS2717/TS2403).

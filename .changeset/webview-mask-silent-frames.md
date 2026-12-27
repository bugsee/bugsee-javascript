---
'@bugsee/webview': patch
---

New launch option `maskSilentFrames` (default off): for a bundle evaluated into a page whose frames loaded earlier, every frame whose window has not reported is masked as a whole (its whole bounding rect, `focused` when it holds focus so the keyboard hides) until it reports; a frame that navigates is masked again until its new document reports.

---
'@bugsee/webview': patch
---

A child frame that cannot be matched to an element, such as a document shown with `<embed>`, masked the whole page even with nothing to hide, so an SVG logo blacked out the recording. It now masks the page only when it may hold something secure (#780).

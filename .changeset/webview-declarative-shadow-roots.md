---
'@bugsee/webview': patch
---

A password field or frame in a declarative open shadow root is masked on a page still streaming in: such a root attaches with no mutation and was not found until something resized the page.

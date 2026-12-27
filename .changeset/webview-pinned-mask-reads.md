---
'@bugsee/webview': patch
---

The masked rects no longer depend on what the page does to the platform after the SDK's script has run. A page global such as `var scrollX = 0`, a named element (`<img name="querySelectorAll">`) or a replaced built-in (`Array.prototype.push`, `querySelectorAll`, the `DOMRect` getters and others) no longer moves a mask, leaves a field out, or empties `snapshot()`. The same holds for a page's own `var parent`, `class Map` or `class Set`, and frames named `body` or `head`. If collecting the rects throws while pushing them, the whole frame is masked until a collection succeeds again.

Limits: a built-in replaced BEFORE the SDK's script runs is still the one the SDK uses, and not every built-in the SDK calls is covered (`WeakSet.prototype.has`, for one, which frame masks depend on).

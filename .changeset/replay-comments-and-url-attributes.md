---
'@bugsee/replay': patch
---

Replay now records HTML comments with no text; they were recorded as written whatever the masking settings. An attribute whose value is wholly a URL (`data-url`, `data-original`, a custom element's attribute) now has its secret query values redacted, like `href`; `name`, `slot` and the `value` of a `<select>` or `<option>` stay as written.

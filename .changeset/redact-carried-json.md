---
'@bugsee/protocol': patch
---

Sensitive fields in JSON carried as text inside a body (a string value, a form field, a multipart part) are now redacted.

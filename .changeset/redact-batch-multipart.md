---
'@bugsee/protocol': patch
---

The requests and responses inside a batch body (`multipart/mixed` with `application/http` parts, including OData change sets) are now redacted by their own Content-Type, and their request lines like any address. Before, a password in such a request went out unredacted.

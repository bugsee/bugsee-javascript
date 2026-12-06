---
'@bugsee/node': patch
---

Dead-sibling recovery no longer copies an undelivered incident into each relaunch's own queue, so an incident recovered across several offline launches is delivered once instead of once per launch.

---
'@bugsee/react': patch
---

The React component stack is display-only context attached to the report it was captured for. It is never written into a `cause` the application owns, and never signed into grouping, so React errors no longer regroup on every deploy or split by browser. A report that is held and never made takes its stack with it. Release note: needs the backend worker release that skips `display_only` links deployed first (#331).

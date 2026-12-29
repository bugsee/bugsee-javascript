---
'@bugsee/capture': patch
'@bugsee/protocol': patch
'@bugsee/webview': patch
---

The resource rows written after `load` in a WebView are portioned by time, not by number: one resource, then more while less than 5 ms are used and the idle period has time left (never more than 8). The compound credential-name pattern of the URL sanitiser is compiled only for a key that can match it, which saves about 1 ms of a cold start; what is redacted does not change.

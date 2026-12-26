---
'@bugsee/webview': minor
'@bugsee/capture': patch
---

Sub-frame (iframe) resource rows (#831): the sub-frame script reports its own Resource Timing when native sets `capture.captureResourceTiming: true` (absent is off, a non-boolean fails closed). Pairs are admitted atomically at the lowest priority class of the frame budget (burst 100 resources, 1,000 rows per frame document) and posted back to back; the resource `initiator` is capped at 64 characters.

---
'@bugsee/node-utils': patch
---

Off-thread capture (`captureWriter: 'worker'`): the ring producer no longer overwrites a frame the I/O worker is still writing to disk. When the producer's drop-oldest backed off from a frame the worker had just claimed, HEAD had already moved past that frame. Later appends then counted its bytes as free and could reuse them mid-`writev`, so a corrupt line (frame-header bytes inside a record) could land in the capture file under heavy drop-oldest pressure. Space is now counted from the frame being read until the worker releases it, and a record that does not fit meanwhile is dropped (counted in `dropped`) instead.

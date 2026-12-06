---
'@bugsee/node-utils': patch
---

Off-thread capture (`captureWriter: 'worker'`): the ring producer no longer overwrites a frame the I/O worker is still writing to disk. When the producer's drop-oldest backed off from a frame the worker had just claimed, HEAD had already moved past that frame. Later appends then counted its bytes as free and could reuse them mid-`writev`, so a corrupt line (frame-header bytes inside a record) could land in the capture file under heavy drop-oldest pressure. Space is now counted from the frame being read until the worker releases it, and a record that does not fit meanwhile is dropped (counted in `dropped`) instead.

The ring writer's `append` also stops treating a record the ring refuses for now (full, and the worker holds the only droppable frame) as oversized. It used to block the host thread on a flush and then write that record synchronously, exactly when the worker was slow. Now the writer nudges the worker without waiting (`flushAndWait(0)`) and retries once. The same-thread fallback worker drains on that nudge, so after a failed drain a recovered disk frees the ring at once. A record still refused is shed and counted like any drop-oldest victim, and a refusal that the retry undoes is not counted. Only a record that can never fit takes the flush-then-main-thread-append path. New `RingProducer.fits(maxPayload)` tells the two apart, and `reserve(maxPayload, countRefusal)` can leave a refusal uncounted.

When a write fails after a short write, the I/O worker now finishes the frame it was writing (still claimed) on the retry. It used to resume at the current HEAD, and if the producer had moved HEAD past that frame meanwhile, the next frame lost its first bytes and the first frame was left torn.

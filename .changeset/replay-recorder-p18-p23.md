---
'@bugsee/rrweb': patch
'@bugsee/replay': patch
---

Session replay masks more by default: the name of a file chosen in a file input, a radio's or checkbox's `value`, fields whose `autocomplete` names a secret, every option of a masked `<select>`, and marked content inside shadow DOM. The recorder no longer breaks or slows a host page: a failed snapshot is retried instead of ending the recording, a cross-origin canvas is recorded as empty instead of throwing, iframe and stylesheet waits and canvas loops are released, and an Angular app sees no change detection caused by the recorder. Selected options set from code, URLs inside CSS and the size of blocked media are recorded correctly, and a style change with many CSS variables no longer stalls the page. An iframe's `srcdoc` (its inline HTML) is no longer recorded, and drawing on a canvas that is moved under a blocked element is no longer recorded. Content that stops being blocked now appears in the replay, a click during a large snapshot is no longer lost, and an element moved right before a snapshot no longer appears twice in the replay. The record bundle grows by about 5.6 KB gzip.

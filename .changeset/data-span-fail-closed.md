---
'@bugsee/core': patch
---

Bun's multi-line `data:` frames (the inline script body is part of the stack text) are now redacted fail-closed: a line of the script body can no longer end the redaction early, so no body text ships in crash frames or the description. The cost is stated plainly: after a `data:` frame whose end cannot be told apart from the script body, the rest of the stack, including cause chains and any later message lines, is dropped (this includes an already redacted `data:` frame followed by a message line). `data:` frames are rare on Node and Chrome, and privacy wins over keeping the frames after them. Frames that follow a cleanly closed Bun `data:` frame are kept as before, and `data:` urls with whitespace or a newline in the mime type are now recognised too.

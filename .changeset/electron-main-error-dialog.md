---
'@bugsee/electron': patch
---

An Electron app shows its "A JavaScript error occurred in the main process" dialog again when it has no `uncaughtException` listener of its own. The SDK's listener silenced it: the app carried on and showed nothing. You may now see a dialog that the SDK used to hide. There is still none where `process` is frozen or `process.listenerCount` has been replaced.

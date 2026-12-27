---
'@bugsee/webview': patch
---

Fix a masking gap with same-origin frame attachments (#893). When an attached frame committed another document (a script-added or still-pending cross-origin iframe, or a same-origin frame navigating cross-origin), the new document's reports were dropped until the frame's `load`, so its fields stayed unmasked for as long as `load` was held back. Those reports are now accepted at once, and a frame whose attached document became unreadable or was hidden (`pagehide`) is masked whole until its current document reports. Behaviour change in the default mode: a frame the parent had attached to, which then shows an unreadable document with no script of ours, is now masked whole until it reports; it used to be legible. With `maskSilentFrames` the SDK no longer attaches from the parent: only the frame's own script report lifts the whole-frame mask.

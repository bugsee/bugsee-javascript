# Wire changelog (host-facing)

What changes on the bridge between the injected scripts and the native host, per release: new message kinds, new `control` fields, new fields on existing messages, changed defaults, and removed behaviour. The schema is `bridge-protocol.schema.json`; the protocol number (`b`) is in `dist/manifest.json`. Releases not listed here changed nothing on the wire. Entries are added in the pull request that changes the wire, under the next release.

## Next release

- **`secure` areas carry `focused`** (#729). A `text` area of the secure field that has input focus carries `focused: true` (absent otherwise), on the `secure` message and on the `snapshot()` pull, so a host can keep hiding its soft keyboard in recorded frames. `bridge-protocol.schema.json` now validates every secure area (`type`, the four edges, optional `focused`), and rejects unknown fields.
- **Masking is not switchable** (#729). No `control` message carries a masking or capture switch, and the `captureObscuring` launch option is deprecated and ignored (one `onError` report per launch). Nothing a host sent before changes on the wire.
- **`control.config.capture`** (#730). New optional field of a `control` message's `config`: a map `{captureNetwork, captureWebSocket, captureLogs, captureBreadcrumbs, captureSystemTraces, captureSystemEvents, detectCrashes}` of booleans (additional keys rejected by the schema, ignored by the SDK) that switches those sources off and on at runtime; effective value = the launch value AND this one, every source on until set; a non-boolean value turns that source off. Masking has no key. Nothing sent before changes. `config.enabledTypes` stays in the schema, now documented as RESERVED (it was never applied). What a native host needs to send: nothing new unless it wants runtime switching; see the README "Switching a source at runtime".
- **A second script, `bugsee-webview-frame.iife.js`** (#730). The masking-only script for sub-frames. It posts the same frame-to-parent secure message the full bundle's sub-frame path already posted (`__bugsee_secure_bubble`); no new kind, no new field.
- **Sub-resource `network` rows** (#831). New rows on the existing `network` kind (no new message, no protocol bump, the bridge payload is not constrained by the schema): `mechanism: "resource"` with a top-level `initiator`, `before` + `complete` pairs, `custom.timings`, and a bridge-only `custom.urlKey` (16 hex chars; native must not store or upload it). The status is absent when unknown. On by default in the WebView (`captureResourceTiming: false` or `captureNetwork: false` turns it off). A native host that reported these resources itself (Android `shouldInterceptRequest`) de-duplicates by `urlKey` + start time + status. Details in the README "Resource timing rows".
- **Defaults and sizes**: none changed on the wire. The full bundle got smaller (see `dist/manifest.json`).

## 0.1.0-beta.10 and earlier

Not tracked here. The protocol is version 1 throughout; the design notes (`docs/design/webview-bridge.md` in the repository) describe each message.

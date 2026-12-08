# @bugsee/rrweb-record 2.4.0

Prebuilt record-only bundle of the Bugsee-hardened rrweb fork. `@bugsee/rrweb` inlines this at build time.

## Provenance

- Source of the CURRENT `record.js`: fork branch `bugsee-port-2.4.0` on `bugsee/rrweb` (`70a856285c6c1462c69c5e11d23d957eeeda8c29`, pushed): the merge of upstream tag `rrweb@2.4.0` into `bugsee-port-2.2.2` (`173dacb0`) plus the P5a-c privacy patches (`BUGSEE_PORT.md` in the fork). The record-path delta against `rrweb@2.4.0` is `bugsee-port-2.4.0.record-path.patch` in this directory (regenerated at that SHA) so a later bump can re-apply the hardening without that checkout.
  - merge of upstream tag `rrweb@2.4.0` into `bugsee-port-2.2.2` (NOT `bugsee-port`: that branch is the older 2.1.7 line and lacks P4)
  - P5a: a cleared input drops its server-rendered default `value` attribute (it was neither the live value nor masked)
  - P5b: `<input type=hidden>` is masked by `maskAllInputs` (CSRF / anti-forgery tokens)
  - P5c: text mask/unmask marks cross a shadow-host boundary (nearest-ancestor-wins still holds). NOTE it cuts both ways: an unmask mark (e.g. `.bugsee-unmask`) on an ancestor of an open shadow host now also unmasks that shadow content under `maskAllText`, which used to stay masked. Known gaps, not part of P5: a cleared `<textarea>` still serializes its default text child (only text masking hides it, so it leaks with `maskAllText:false`), and `@bugsee/replay`'s attribute masking (`maskMarkedAttribute`, `closest`) does not cross a shadow boundary.
  - P4 iframe-block kept over the weaker upstream #1964 check
  - media-element guard (from 2.2.1) uses `AUDIO`/`VIDEO` `nodeName` (cross-realm; upstream `instanceof HTMLMediaElement` dropped iframe media)
  - 2.4.0 record-path changes landed: StyleSheetMirror WeakMap-only (#1987), duck-typed RRNodes in `hasShadowRoot` so rrdom is not bundled into the recorder (#2024), `getUntaintedPrototype` iframe cleanup (#1770), skip inlining blocked images (#1965), CSSOM style-diff under `style-src-attr 'none'` (#2027)
- Recipe: from `packages/rrweb/` of a `bugsee/rrweb` checkout at that SHA, run `vite build --config vite.config.entries.js` then the FORK's esbuild (0.21.5; the SDK's 0.28.2 emits different bytes, sha `3884030c…`) `esbuild dist/rrweb-record.js --bundle --minify --format=esm --outfile=<sdk-checkout>/vendor/rrweb-record/record.js`, where `<sdk-checkout>` is this repository's root (then update the sha256 pinned in `packages/rrweb/src/index.test.ts`)
- Size: 139598 B raw / 44061 B gzip (`gzip -9`), sha256 `f75b12cc7cbd4c40e20e263d775192333beaf4a054bccab7f113d8cd589a2f21`. (Before P5 it was 139432 B / 43956 B, sha256 `e54d950e...29a6`, which an independent rebuild reproduced byte-for-byte.) Smaller than the 2.3.1/2.2.2 bundle (198460 B / 62430 B gzip) because the recorder no longer pulls in rrdom.

This directory is a stand-in for a `bugsee-dist-*` branch of `bugsee/rrweb`; none exists yet. Once it is, switch `packages/rrweb` back to a git pin.

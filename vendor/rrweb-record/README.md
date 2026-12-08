# @bugsee/rrweb-record 2.4.0

Prebuilt record-only bundle of the Bugsee-hardened rrweb fork. `@bugsee/rrweb` inlines this at build time.

## Provenance

- Source of the CURRENT `record.js`: local merge `bugsee-port-2.4.0` (`2c269a465272d01f3ebc28c0c83d9faf9d4ed527`). **Not pushed to `bugsee/rrweb`** (403: Cursor GitHub App is installed only on `bugsee/bugsee-javascript`). The SHA is a local merge of upstream tag `rrweb@2.4.0` into `bugsee-port-2.2.2`; it is not reachable on the remote. The record-path delta against `rrweb@2.4.0` is `bugsee-port-2.4.0.record-path.patch` in this directory (record sources, snapshot, utils, and `packages/rrweb/src/types.ts` so a later bump typechecks) so the hardening can be re-applied without that checkout.
  - merge of upstream tag `rrweb@2.4.0` into `bugsee-port-2.2.2`
  - P4 iframe-block kept over the weaker upstream #1964 check
  - media-element guard (from 2.2.1) uses `AUDIO`/`VIDEO` `nodeName` (cross-realm; upstream `instanceof HTMLMediaElement` dropped iframe media)
  - 2.4.0 record-path changes landed: StyleSheetMirror WeakMap-only (#1987), duck-typed RRNodes in `hasShadowRoot` so rrdom is not bundled into the recorder (#2024), `getUntaintedPrototype` iframe cleanup (#1770), skip inlining blocked images (#1965), CSSOM style-diff under `style-src-attr 'none'` (#2027)
- Recipe: from `packages/rrweb/` of that local checkout, run `vite build --config vite.config.entries.js` then `esbuild dist/rrweb-record.js --bundle --minify --format=esm --outfile=<sdk-checkout>/vendor/rrweb-record/record.js`, where `<sdk-checkout>` is this repository's root (then update the sha256 pinned in `packages/rrweb/src/index.test.ts`)
- Size: 139432 B raw / 43956 B gzip (`gzip -9`). Two clean rebuilds were byte-identical (sha256 `e54d950ed5ee471144c9b2775fbda71c6ba2dc7cda406fe5cc74e293c9e129a6`). Smaller than the 2.3.1/2.2.2 bundle (198460 B / 62430 B gzip) because the recorder no longer pulls in rrdom.

This directory is a stand-in for a `bugsee-dist-*` branch of `bugsee/rrweb`; none exists yet. Once it is, switch `packages/rrweb` back to a git pin.

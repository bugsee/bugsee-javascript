# @bugsee/rrweb-record 2.3.1

Prebuilt record-only bundle of the Bugsee-hardened rrweb fork. `@bugsee/rrweb` inlines this at build time.

## Provenance

- Source of the CURRENT `record.js` (a 2.2.2-derived build; verified byte-identical against an upstream 2.3.1 rebuild, see below): `bugsee-port-2.2.2` (`36632a33bc59c040d8d1abdc218a24aa3cdeedbd`, branch `bugsee-port-2.2.2` on `bugsee/rrweb`)
  - merge of upstream tag `rrweb@2.2.2` into `bugsee-port-2.2.0-iframe-block`
  - P4 iframe-block kept over the weaker upstream #1964 check
  - media-element guard (from 2.2.1) uses `AUDIO`/`VIDEO` `nodeName` (cross-realm; upstream `instanceof HTMLMediaElement` dropped iframe media)
- Recipe: from `packages/rrweb/` of a `bugsee/rrweb` checkout (`bugsee-port-2.2.2`), run `vite build --config vite.config.entries.js` then `esbuild dist/rrweb-record.js --bundle --minify --format=esm --outfile=<sdk-checkout>/vendor/rrweb-record/record.js`, where `<sdk-checkout>` is this repository's root (then update the sha256 pinned in `packages/rrweb/src/index.test.ts`)
- Size: 198460 B raw / 62529 B gzip (`gzip -9`). Two clean rebuilds were byte-identical.
- 2.3.1: upstream `rrweb@2.2.2...rrweb@2.3.1` has no record-path source diff, and a rebuild of the record-only bundle from the fork merged with `rrweb@2.3.1` was byte-identical to the 2.2.2 bundle (same sha256), so `record.js` is unchanged and only the version label/peer ranges moved. No `bugsee-port-2.3.1` branch or SHA exists yet (the verification merge was local); when the next bump needs a real rebuild, create the port branch, record its SHA here and update the pinned sha256.

This directory is a stand-in for a `bugsee-dist-*` branch of `bugsee/rrweb`; none exists yet. Once it is, switch `packages/rrweb` back to a git pin.

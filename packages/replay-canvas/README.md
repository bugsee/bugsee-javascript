# @bugsee/replay-canvas

Opt-in canvas recording for Bugsee session replay: makes `<canvas>` content (2D and WebGL) show up in replays instead of a blank box. Browser only.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

You do not need to install this package. It is a dependency of `@bugsee/browser` (and so of `@bugsee/bugsee`) and is loaded lazily, only when you enable it with the `replay.canvas` launch option. It is off by default. Install `@bugsee/bugsee` instead:

```bash
npm install @bugsee/bugsee
```

## Usage

```ts
import { launch } from '@bugsee/bugsee';

await launch('YOUR_APP_TOKEN', {
  replay: {
    canvas: { fps: 2, quality: 0.6, imageType: 'image/webp' },
  },
});

// Or enable it with defaults:
// await launch('YOUR_APP_TOKEN', { replay: { canvas: true } });
```

Canvas pixels are recorded unmasked. Enable it only for canvases that never show sensitive data. To record only specific canvases, set `replay.blockAllCanvas: true` and mark the ones to record with the `bugsee-show` class or a `data-bugsee-show` attribute.

## Options

The `replay.canvas` option takes `true` or an object:

- `fps`: snapshots per second (clamped to 1 to 60, default `2`), or `'all'` to record every draw call (heavier).
- `quality`: snapshot quality from 0 to 1, default `0.6`.
- `imageType`: `'image/webp'` (default) or `'image/jpeg'`.
- `trustedTypesPolicy`: only for a page that enforces Trusted Types (`Content-Security-Policy: require-trusted-types-for 'script'`) and restricts policy names with a `trusted-types` allowlist. See below.

## Trusted Types pages

Snapshot mode (`fps` not `'all'`) draws frames in a Web Worker, and a worker's script URL is a Trusted Types sink. The recorder creates one private policy named `bugsee-rrweb` (once per page; it only ever passes its own worker URL, and it never installs a `default` policy), so on a page with no `trusted-types` allowlist there is nothing to do.

If your page has a `trusted-types` allowlist, either:

- add `bugsee-rrweb` to it: `trusted-types your-policy bugsee-rrweb`; or
- pass your own policy, which must be on the allowlist too. Anything with `createScriptURL(url)` works (such as the result of `trustedTypes.createPolicy`), or a function `(url) => TrustedScriptURL`. Only the recorder's own `blob:` or `data:` worker URL is ever given to it:

```ts
// Accept only a blob: URL of your own origin (the recorder's worker URL). A data: URL is refused on purpose: the recorder only
// falls back to it when the blob: one failed, and a data: URL carries arbitrary script, which a policy should not bless.
const policy = window.trustedTypes.createPolicy('my-app-worker', {
  createScriptURL: (url) => {
    if (url.startsWith(`blob:${location.origin}/`)) return url;
    throw new TypeError('not the Bugsee worker');
  },
});
await launch('YOUR_APP_TOKEN', { replay: { canvas: { trustedTypesPolicy: policy } } });
```

Keep the policy as narrow as you can: whoever holds it can turn any URL it accepts into a `TrustedScriptURL`, which is broader than the recorder's own `bugsee-rrweb` policy (that one accepts only the exact URL it is handed at that moment, and is never exposed). One consequence: a page `default` policy never sees the worker URL while `bugsee-rrweb` is allowed (a `TrustedScriptURL` object is not passed through the default policy). If you want your default policy to be the gate, leave `bugsee-rrweb` off the allowlist. If neither works, canvas snapshots stay off for the page, `onError` gets one notice, and the DOM replay is unaffected. `fps: 'all'` builds no worker and needs none of this. On a page with a `trusted-types` directive only one copy of the recorder can create `bugsee-rrweb` (a second bundle is refused the name as a duplicate unless the directive has `'allow-duplicates'`): in that case pass `trustedTypesPolicy` too. Creating a policy that the allowlist refuses is reported by the browser as a `securitypolicyviolation` (and to the site's CSP report endpoint, if any).

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/replay-canvas
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.

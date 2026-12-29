import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'adapter-cloudflare-9';
import { defineConfig } from 'vite';

// Real SvelteKit 3 + adapter-cloudflare 9 (configured by `wrangler.jsonc`; the Workers runtime is workerd). Neither adapter 9 nor 10 gives
// handlers an `event.platform`, so @bugsee/sveltekit/edge must reach `waitUntil` through `cloudflare:workers`.
// `src` is a link to the adapter 10 app's: one app, two adapters.
// The collector port is only known at test time: it is baked in at build time.
export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
  define: { __BUGSEE_ENDPOINT__: JSON.stringify(process.env.BUGSEE_ENDPOINT ?? '') },
  ssr: { noExternal: [/@bugsee\//, 'bugsee'] },
});

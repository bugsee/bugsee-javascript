import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// Real SvelteKit 3 + adapter-cloudflare 10 (configured by `cloudflare.config.ts`; the Workers runtime is workerd). Neither adapter 9 nor 10 gives
// handlers an `event.platform`, so @bugsee/sveltekit/edge must reach `waitUntil` through `cloudflare:workers`.
// The collector port is only known at test time: it is baked in at build time.
export default defineConfig({
  plugins: [sveltekit({ adapter: adapter({ inspectorPort: false }) })],
  define: { __BUGSEE_ENDPOINT__: JSON.stringify(process.env.BUGSEE_ENDPOINT ?? '') },
  ssr: { noExternal: [/@bugsee\//, 'bugsee'] },
});

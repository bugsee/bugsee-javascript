import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

// Real SvelteKit 3 + adapter-cloudflare 9 (the Workers runtime is workerd). Adapter 9 gives handlers NO
// `event.platform`, so @bugsee/sveltekit/edge must reach `waitUntil` through `cloudflare:workers`.
// The collector port is only known at test time: it is baked in at build time.
export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
  define: { __BUGSEE_ENDPOINT__: JSON.stringify(process.env.BUGSEE_ENDPOINT ?? '') },
  ssr: { noExternal: [/@bugsee\//, 'bugsee'] },
});

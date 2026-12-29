// Plain object on purpose: `defineConfig` from `cf/config` would need the whole `cf` CLI as a dependency.
export default {
  worker: {
    name: 'bugsee-sveltekit-cf-e2e',
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['nodejs_compat'],
  },
};

// A server route that throws a real 500 — Nitro fires its `error` hook, which @bugsee/nuxt's installed
// Nitro plugin reports to the collector. Nuxt 5 turns Nitro server auto-imports off, so the helper is imported.
import { defineEventHandler } from 'nuxt/server';

export default defineEventHandler(() => {
  throw new Error('e2e nitro boom');
});

// Compile-time consumer check (issue #261): the README snippets must compile under strict TypeScript.
// `env` in the config callback is usable unannotated, and an annotated `Env` is also accepted. Never executed.
import { instrumentDurableObject } from './instrument-durable-object';
import { withBugsee } from './with-bugsee';

interface Env {
  BUGSEE_APP_TOKEN: string;
}

export const unannotated = withBugsee((env) => env.BUGSEE_APP_TOKEN, {
  fetch: async () => new Response('ok'),
});
export const annotated = withBugsee((env: Env) => env.BUGSEE_APP_TOKEN, {
  fetch: async (_request: Request, env: Env) => new Response(env.BUGSEE_APP_TOKEN),
});
export const options = withBugsee((env) => ({ appToken: env.BUGSEE_APP_TOKEN, appVersion: '1' }), {
  fetch: async () => new Response('ok'),
});

class CounterBase {}
export const Counter = instrumentDurableObject((env) => env.BUGSEE_APP_TOKEN, CounterBase);

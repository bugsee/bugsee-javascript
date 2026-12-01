// Compile-time consumer check (issue #261): the REAL `elysia` app must be accepted by `setupElysia`'s
// structural `ElysiaAppLike` under strict TypeScript, with no cast — including an app that has already
// been given a typed plugin/state chain. Never executed.
import { Elysia } from 'elysia';
import { setupElysia } from './hooks';

export const plain = (): void => setupElysia(new Elysia());
export const chained = (): void =>
  setupElysia(
    new Elysia()
      .state('n', 1)
      .decorate('d', 2)
      .get('/u/:id', ({ params }) => params.id),
  );

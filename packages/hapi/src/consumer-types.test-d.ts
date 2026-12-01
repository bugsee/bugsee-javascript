// Compile-time consumer check (issue #261): the REAL `@hapi/hapi` `Server` must be accepted by
// `setupHapi`'s structural `HapiServerLike` under strict TypeScript, with no cast. Never executed.
import type { Server } from '@hapi/hapi';
import { setupHapi } from './hooks';

export const instrument = (server: Server): void => setupHapi(server);

// Compile-time consumer check (issue #261): the REAL vue-router `Router` must be accepted by the structural
// `VueRouterLike` under `exactOptionalPropertyTypes` (see tsconfig.exact.json). Never executed.
import type { Router } from 'vue-router';
import { instrumentVueRouter } from './router';

export const instrument = (router: Router): void => instrumentVueRouter(router);

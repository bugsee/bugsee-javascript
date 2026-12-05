// A SECOND, separately bundled copy of `@bugsee/browser` on the same page (a widget or a micro-frontend that ships its own SDK) for
// `test/concurrent-launch.browser.e2e.ts`. It only exposes its own `launch`, so the scenario can start it in the same tick as the
// application's launches: the two copies share nothing but the page's carrier slot on `globalThis`.
import { launch } from '@bugsee/browser';

(window as unknown as { __E2E_COPY_LAUNCH__: typeof launch }).__E2E_COPY_LAUNCH__ = launch;

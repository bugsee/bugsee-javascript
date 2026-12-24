import { neverThrow } from '@bugsee/node';
import { readCallerOptions } from '@bugsee/util';
import { bugseeHono, type HonoAdapterOptions, type HonoMiddleware } from './middleware';

// One-call setup over the Bugsee Hono middleware. Call it once
// at startup; the single middleware opens the per-request context, runs the APM transaction, and reports
// the error Hono's compose caught (via c.error, filed unhandled) without touching your `onError`.

/** The minimal Hono application surface setupHono needs. */
export interface HonoApp {
  use(middleware: HonoMiddleware): unknown;
}

/** Register the Bugsee middleware on the app. Call once at startup, before your routes. */
/**
 * CONTAINED. This runs at SERVER BOOTSTRAP, walking a host-supplied app/server object and calling its
 * registration methods. An unguarded throw here does not cost one report — it stops the application
 * starting at all, which is the most severe form of the failure this guard exists to prevent.
 *
 * The failure is routed to `onError`, NOT swallowed. Containing a bootstrap failure silently would trade
 * this crash for a defect that silently disables a feature; reporting it keeps the
 * app alive AND tells anyone who wired a sink that instrumentation did not install.
 */
export function setupHono(app: HonoApp, givenOptions: HonoAdapterOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` itself was read raw, so `null` or a revoked Proxy threw out of bootstrap.
  const options = readCallerOptions<HonoAdapterOptions>('setupHono', givenOptions);
  neverThrow(() => setupHonoUnsafe(app, options), options.onError);
}

function setupHonoUnsafe(app: HonoApp, options: HonoAdapterOptions = {}): void {
  app.use(bugseeHono(options));
}

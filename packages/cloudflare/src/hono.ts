import { ReflectApply, readCallerOptions } from '@bugsee/util';
import {
  type Bugsee,
  type CaptureEdgeErrorOptions,
  captureEdgeCallSite,
  captureEdgeError,
} from '@bugsee/vercel-edge';

// Hono integration for Workers. `withBugsee` only observes errors that PROPAGATE out of the handler; Hono's
// `compose` catches a route's throw and answers through `app.onError` (default: a plain 500), so the throw
// never reaches the wrapper and nothing is reported. `honoOnError` is the `app.onError` handler that reports
// and answers as Hono would have. Structural types only: `hono` is not a dependency.

/** The slice of Hono's context the handler touches (structural: a real `Context` is assignable). */
export interface HonoErrorContextLike {
  text(text: string, status: 500): Response;
  /** Rebuilds a response carrying the headers middleware already set on the context (CORS, for one). */
  // biome-ignore lint/suspicious/noExplicitAny: Hono's `newResponse` is an overloaded generic; `any` keeps a real Context assignable.
  newResponse(data: any, init: any): Response;
}

/**
 * An app-owned `app.onError` handler: its response wins. It is a recovery path, so the report waits for its verdict:
 * HANDLED if it returns a response, UNHANDLED if it throws/rejects (#684). A handler that never settles files nothing.
 */
export type HonoErrorHandler<C extends HonoErrorContextLike = HonoErrorContextLike> = (
  error: Error,
  c: C,
) => Response | Promise<Response>;

export interface HonoOnErrorOptions<C extends HonoErrorContextLike = HonoErrorContextLike>
  extends Pick<CaptureEdgeErrorOptions, 'carrier' | 'onError'> {
  /** The launched client; default the isolate-singleton client launched by `withBugsee`. */
  client?: Bugsee;
  /** Your own error handler (e.g. a JSON error body), called for every error incl. HTTPException. Default: Hono's own behavior. */
  handler?: HonoErrorHandler<C>;
}

// Duck-typed like `@bugsee/hono`: an HTTPException is deliberate control flow, not a failure.
// Guarded (round 22): a thrown value whose `getResponse` cannot be read is an ordinary error, never a throw out of onError.
const isHttpException = (err: unknown): err is { getResponse(): Response } => {
  try {
    return typeof (err as { getResponse?: unknown } | null | undefined)?.getResponse === 'function';
  } catch {
    return false;
  }
};

/**
 * Build a Hono `app.onError` handler that reports the error to Bugsee and responds.
 *
 * ```ts
 * const app = new Hono();
 * app.onError(honoOnError());
 * export default withBugsee((env) => env.BUGSEE_APP_TOKEN, app);
 * ```
 *
 * Must run inside `withBugsee`, whose `ctx.waitUntil` flush delivers the report.
 *
 * A Hono `HTTPException` is not reported; it goes to your `handler` if given, otherwise its own response is
 * returned with the headers middleware set.
 */
export function honoOnError<C extends HonoErrorContextLike = HonoErrorContextLike>(
  givenOptions: HonoOnErrorOptions<C> = {},
): (error: Error, c: C) => Response | Promise<Response> {
  // Read ONCE, guarded, at creation (round 23): read raw on every error, a revoked Proxy or a throwing getter threw out of Hono's own
  // error path in place of the app's 500.
  const options = readCallerOptions<HonoOnErrorOptions<C>>('honoOnError', givenOptions, [
    'client',
    'carrier',
    'onError',
    'handler',
  ]);
  const onError = (error: Error, c: C): Response | Promise<Response> => {
    const deliberate = isHttpException(error);
    // Captured NOW (not for a never-reported HTTPException): a report filed after an async handler settles would see only
    // microtask frames (#684).
    const callSiteStack = deliberate ? undefined : captureEdgeCallSite(onError);
    const file = (recovered: boolean): void => {
      captureEdgeError(error, {
        ...(options.client !== undefined ? { client: options.client } : {}),
        ...(options.carrier !== undefined ? { carrier: options.carrier } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        recovered,
        ...(callSiteStack !== undefined ? { callSiteStack } : {}),
      });
    };
    if (options.handler !== undefined) {
      // The app supplied a recovery path, so the report waits for its verdict (#684): handled if it returns a response,
      // unhandled if it throws or rejects (the same error rethrown is then deduped by the client: still ONE report).
      // An HTTPException is deliberate control flow: not reported, but still routed to the handler.
      let result: Response | Promise<Response>;
      try {
        result = options.handler(error, c);
      } catch (thrown) {
        if (!deliberate) file(false);
        throw thrown;
      }
      if (deliberate) return result;
      // `then` is read ONCE and called through that reference: a hostile getter or a throwing `then` proves no recovery.
      let thenFn: unknown;
      try {
        thenFn = (result as Promise<Response> | null)?.then;
      } catch {
        file(false);
        return result;
      }
      if (typeof thenFn !== 'function') {
        file(true);
        return result;
      }
      try {
        return ReflectApply(thenFn, result, [
          (res: Response) => {
            file(true);
            return res;
          },
          (thrown: unknown) => {
            file(false);
            throw thrown;
          },
        ]) as Promise<Response>;
      } catch {
        file(false);
        return result;
      }
    }
    if (!deliberate) file(false); // no app recovery path: Hono's default 500 is not one
    if (deliberate) {
      // Same as Hono's default: keep the headers set on the context.
      const res = error.getResponse();
      return c.newResponse(res.body, res);
    }
    console.error(error); // Hono's default logs the error; keep it visible in `wrangler tail`
    return c.text('Internal Server Error', 500);
  };
  return onError;
}

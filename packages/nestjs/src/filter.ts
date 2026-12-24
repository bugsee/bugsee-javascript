import { captureCallSiteStack, readCallerOptions } from '@bugsee/core';
import type { Bugsee } from '@bugsee/node';
import { ReflectApply } from '@bugsee/util';
import { type ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import {
  defaultGetClient,
  defaultShouldReport,
  matchedRoute,
  type NestAdapterOptions,
  type NestHttpRequest,
  reportErrorOnce,
} from './shared';

// The OPT-IN error seam for @bugsee/nestjs (errorCapture: 'filter' | 'both'). Unlike the interceptor, a
// global exception filter is Nest's single convergence point for EVERY error — including those thrown in
// GUARDS and pipes, which the interceptor cannot see (verified).
// The cost: it imports @nestjs/core (BaseExceptionFilter) at runtime (a peer) and, being a catch-all,
// can collide with a user's own global filter — for that case use {@link BugseeExceptionCaptured} on
// their filter instead. This filter REPORTS then DELEGATES to super.catch(), so Nest formats the response
// exactly as it would by default — the report is a pure side effect.

// `Catch()` is applied FUNCTIONALLY (not as decorator syntax) so the source needs no decorator transform.
// An empty Catch() means "catch all exceptions" (the global catch-all).
class BugseeExceptionFilter extends BaseExceptionFilter {
  private readonly getClient: () => Bugsee | undefined;
  private readonly shouldReport: (err: unknown) => boolean;
  private readonly reported: WeakSet<object> | undefined;

  constructor(
    options: NestAdapterOptions = {},
    reported?: WeakSet<object>,
    // The http adapter BaseExceptionFilter needs to format the response. setupNest passes
    // `app.getHttpAdapter()`; omitted in unit tests where super.catch is stubbed.
    applicationRef?: ConstructorParameters<typeof BaseExceptionFilter>[0],
  ) {
    super(applicationRef);
    // Read ONCE, guarded (round 20): a `null` / revoked-Proxy argument threw out of the DI container building the filter.
    const read = readCallerOptions<NestAdapterOptions>('BugseeExceptionFilter', options);
    this.getClient = read.getClient ?? defaultGetClient;
    this.shouldReport = read.shouldReport ?? defaultShouldReport;
    this.reported = reported;
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    try {
      const client = this.getClient();
      if (client !== undefined) {
        const req = host.switchToHttp().getRequest<NestHttpRequest>();
        reportErrorOnce(client, exception, {
          shouldReport: this.shouldReport,
          route: matchedRoute(req),
          reported: this.reported,
        });
      }
    } catch {
      // reporting must never replace Nest's exception handling
    }
    super.catch(exception, host); // delegate → Nest's standard response formatting, unchanged
  }
}
Catch()(BugseeExceptionFilter); // apply the catch-all metadata (side effect on the class)

export { BugseeExceptionFilter };

/**
 * Method decorator for users who already have their OWN global exception filter (two catch-all filters
 * would collide). Apply it to your filter's `catch` method: it runs your original `catch` unchanged and reports the exception to
 * Bugsee once that filter has settled. Your filter is the app's recovery path, so the report is HANDLED when it returns (or
 * resolves) and UNHANDLED when it throws (or rejects): the error then escaped the app (#689). This is the escape hatch instead of
 * registering {@link BugseeExceptionFilter}.
 *
 * With the `interceptor` seam installed (`setupNest`'s default) the interceptor has already filed the error (unhandled) before any
 * filter runs (for an error thrown in a handler, service or pipe; a guard error never reaches it), and the client keeps ONE report per error, so the interceptor's verdict stands. For the filter's verdict to count, wire
 * `createBugseeMiddleware()` and the decorated filter without the interceptor.
 */
export function BugseeExceptionCaptured(givenOptions: NestAdapterOptions = {}): MethodDecorator {
  // Read ONCE, guarded (round 20): a `null` / revoked-Proxy argument threw out of the class definition.
  const options = readCallerOptions<NestAdapterOptions>('BugseeExceptionCaptured', givenOptions);
  const getClient = options.getClient ?? defaultGetClient;
  const shouldReport = options.shouldReport ?? defaultShouldReport;
  const decorator = (
    _target: object,
    _propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ): PropertyDescriptor => {
    const original = descriptor.value as (
      this: unknown,
      exception: unknown,
      host: ArgumentsHost,
      ...rest: unknown[]
    ) => unknown;
    descriptor.value = function bugseeCapturedCatch(
      this: unknown,
      exception: unknown,
      host: ArgumentsHost,
      ...rest: unknown[]
    ): unknown {
      // Taken NOW: a report filed after an async filter settles would see only microtask frames.
      const callSiteStack = captureCallSiteStack(bugseeCapturedCatch);
      const file = (recovered: boolean): void => {
        try {
          const client = getClient();
          if (client !== undefined) {
            const req = host.switchToHttp().getRequest<NestHttpRequest>();
            reportErrorOnce(client, exception, {
              shouldReport,
              route: matchedRoute(req),
              recovered,
              ...(callSiteStack !== undefined ? { callSiteStack } : {}),
            });
          }
        } catch {
          // never let reporting break the user's filter
        }
      };
      let result: unknown;
      try {
        result = original.apply(this, [exception, host, ...rest]);
      } catch (thrown) {
        file(false); // the app's filter itself failed: nobody recovered
        throw thrown;
      }
      // `then` is read ONCE and called through that reference: a hostile getter or a throwing `then` proves no recovery.
      let thenFn: unknown;
      try {
        thenFn = (result as { then?: unknown } | null | undefined)?.then;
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
          (value: unknown) => {
            file(true);
            return value;
          },
          (thrown: unknown) => {
            file(false);
            throw thrown;
          },
        ]);
      } catch {
        file(false);
        return result;
      }
    };
    return descriptor;
  };
  return decorator as MethodDecorator;
}

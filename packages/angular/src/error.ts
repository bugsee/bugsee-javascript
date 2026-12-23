import {
  type AdapterMechanism,
  neverThrow,
  type ReportErrorOptions,
  readCallerOptions,
  reportError,
} from '@bugsee/web-adapter';
import {
  isWrapper,
  observeZoneUnhandledRejections,
  report as reportZoneRejection,
} from './zone-rejections';

// The @bugsee/angular ERROR SEAM (the thin-adapter pattern for Angular). Angular
// reports uncaught errors through its injectable `ErrorHandler` (`handleError(error)`); the app replaces it
// via `{ provide: ErrorHandler, useClass: BugseeErrorHandler }`. We report the error to the launched Bugsee
// client, UNWRAPPING Angular's error wrapper (`error.ngOriginalError`) to the real thrown error, and DELEGATE
// to a chained handler (e.g. the default ErrorHandler) so the app keeps its console logging. A STRUCTURAL
// PEER over the duck-typed `handleError` contract (no `@angular/core` import) → version-agnostic +
// unit-testable. A no-op when no SDK is launched.

/** Capture mechanism for an Angular error report (the `logException` mechanism vocabulary). */
export type AngularErrorMechanism = AdapterMechanism;

/** Options for the Angular error seam (client resolver + mechanism). */
export type AngularErrorOptions = Omit<ReportErrorOptions, 'labels' | 'handled'>;

/** Unwrap Angular's error wrapper to the real thrown error: `error.ngOriginalError` when present, else the
 *  error itself (also for a non-object thrown value). NOTE: `ngOriginalError` is the wrapper field Angular
 *  ≤18 set (its own ErrorHandler unwrapped it); Angular 19+ removed the wrapper and forwards the raw error
 *  straight to `handleError`, so this read is simply a best-effort no-op there (returns the error unchanged).
 *  Either way the right error is reported. */
function originalError(error: unknown): unknown {
  if (error !== null && typeof error === 'object' && 'ngOriginalError' in error) {
    const wrapped = (error as { ngOriginalError?: unknown }).ngOriginalError;
    if (wrapped !== undefined && wrapped !== null) return wrapped;
  }
  return error;
}

/** Report an Angular error to the launched Bugsee client (unwrapping `ngOriginalError`). A no-op when no SDK
 *  is launched. */
export function reportAngularError(error: unknown, givenOptions: AngularErrorOptions = {}): void {
  // Read ONCE, guarded (round 20): `options.onError` (the guard's own sink, below) was read RAW, so `null` or a revoked Proxy threw out
  // of this export into Angular's error pipeline.
  const options = readCallerOptions<AngularErrorOptions>('reportAngularError', givenOptions);
  // The unwrap is contained SEPARATELY from the report, and falls back to the raw error. `originalError`
  // probes a value the HOST threw — `'ngOriginalError' in error` fires a proxy's `has` trap and the read
  // fires a getter, either of which can throw. Unguarded and outside `reportError`'s own guard, that threw
  // straight out of this PUBLIC export, and inside `createAngularErrorHandler` it was swallowed together
  // with the report — so an exotic thrown value cost the error report entirely. Unwrapping is a
  // best-effort refinement (Angular ≤18 only); losing it must never lose the error.
  let target = error;
  neverThrow(() => {
    target = originalError(error);
  }, options.onError);
  // An unhandled promise rejection INSIDE NgZone: zone.js throws its wrapper (`Error('Uncaught (in promise): …')` carrying
  // `rejection`/`promise`/`zone`/`task`) into the zone, so it lands here. It is the same fault a rejection outside the zone is
  // (zone-rejections.ts), so it takes the same path: mechanism `unhandledrejection`, `handled` from the
  // `reportUnhandledRejectionsAsHandled` launch option. zone.js's raw mode (`DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION`)
  // throws the bare reason, which cannot be told from a sync throw: it stays `angular.error_handler`.
  // The `rejection` read is part of the detection: a getter that throws leaves the sync classification below (the error is not lost).
  let zoneRejection: { value: unknown } | undefined;
  neverThrow(() => {
    if (isWrapper(error)) zoneRejection = { value: error.rejection };
  }, options.onError);
  if (zoneRejection !== undefined) {
    const rejected = zoneRejection;
    neverThrow(
      () =>
        // the boundary is moot (a rejection never has an application call site); a caller's `mechanism` is ignored here on purpose:
        // the wrapper IS an `unhandledrejection`
        reportZoneRejection(rejected.value, options, reportAngularError, {
          extraDescription: options.extraDescription,
          displayContext: options.displayContext,
        }),
      options.onError,
    );
    return;
  }
  // `ErrorHandler` is the framework's last stop: the application supplied no recovery path (a chained `delegate` only logs), so the error
  // is UNHANDLED, exactly the classification the same fault gets from `window.onerror` when zone.js does not route it here.
  reportError(target, {
    mechanism: 'angular.error_handler',
    callSiteBoundary: reportAngularError,
    ...options,
    handled: false,
  });
}

export interface AngularErrorHandlerOptions extends AngularErrorOptions {
  /** A chained handler run AFTER reporting — e.g. the default `ErrorHandler` so console logging is kept. */
  delegate?: { handleError(error: unknown): void };
  /**
   * Also report unhandled promise rejections raised OUTSIDE the Angular zone, which zone.js swallows (they never reach
   * this handler nor a window `unhandledrejection` listener; see {@link observeZoneUnhandledRejections}). Installed when the
   * handler is created; a no-op without zone.js. Default `true`; `false` leaves zone.js's handler alone.
   */
  observeZoneRejections?: boolean;
}

/** Build an `ErrorHandler`-shaped object (`{ handleError }`) that reports the error then delegates. For the
 *  configurable wiring: `{ provide: ErrorHandler, useFactory: () => createAngularErrorHandler({ delegate }) }`. */
export function createAngularErrorHandler(givenOptions: AngularErrorHandlerOptions = {}): {
  handleError(error: unknown): void;
  /** Releases this handler's zone rejection observer. Angular calls it when the injector that owns the handler is destroyed. */
  ngOnDestroy(): void;
} {
  // Read ONCE, at build, guarded (round 20): `options.onError` / `delegate` were read RAW on every error, so `null` or a revoked Proxy
  // threw into Angular's error pipeline and skipped the delegate.
  const options = readCallerOptions<AngularErrorHandlerOptions>(
    'createAngularErrorHandler',
    givenOptions,
  );
  let release: (() => void) | undefined;
  if (options.observeZoneRejections !== false) {
    neverThrow(() => {
      release = observeZoneUnhandledRejections({
        ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
    }, options.onError);
  }
  return {
    ngOnDestroy: function bugseeHandlerDestroy() {
      const done = release;
      release = undefined;
      if (done !== undefined) neverThrow(done, options.onError);
    },
    handleError: function bugseeHandleError(error: unknown) {
      // Contained: unguarded, an SDK failure escaped into Angular's error pipeline AND skipped
      // the delegate below — so the app lost both its error handling and its own handler.
      neverThrow(
        () => reportAngularError(error, { callSiteBoundary: bugseeHandleError, ...options }),
        options.onError,
      );
      options.delegate?.handleError(error); // keep a chained handler (e.g. the default ErrorHandler)
    },
  };
}

/**
 * Angular's OWN default `ErrorHandler` behaviour, reproduced.
 *
 * `{ provide: ErrorHandler, useClass: BugseeErrorHandler }` — the wiring this adapter documents as its
 * primary one — REPLACES whatever handler the application had. With nothing chained, an app that provided a
 * custom `ErrorHandler` lost it silently, and an app that provided none lost Angular's default, which is the
 * only thing that surfaces an uncaught error in the console. Measured against real `@angular/core`: the
 * default prints one `console.error('ERROR', error)`; resolving `BugseeErrorHandler` printed none.
 *
 * Angular is a structural peer here — never imported — so its default is reproduced rather than delegated to.
 */
const angularDefaultErrorHandler = {
  handleError(error: unknown): void {
    console.error('ERROR', error);
  },
};

/** A parameterless `ErrorHandler` (duck-typed) reporting via the carrier client — for the simple wiring
 *  `{ provide: ErrorHandler, useClass: BugseeErrorHandler }`. Chains to Angular's DEFAULT behaviour, so the
 *  documented one-liner adds Bugsee instead of silently removing the app's error surfacing. An app with its
 *  own custom `ErrorHandler` should use {@link createAngularErrorHandler} with an explicit `delegate`. */
export class BugseeErrorHandler {
  readonly #handler = createAngularErrorHandler({
    delegate: angularDefaultErrorHandler,
    // the outermost SDK frame when Angular calls `handleError` on this class
    callSiteBoundary: BugseeErrorHandler.prototype.handleError,
  });
  handleError(error: unknown): void {
    this.#handler.handleError(error);
  }
  /** Angular calls this when the injector is destroyed (a destroyed app, a finished TestBed test): the zone observer is released. */
  ngOnDestroy(): void {
    this.#handler.ngOnDestroy();
  }
}

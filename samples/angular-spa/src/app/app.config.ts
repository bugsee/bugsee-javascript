import { ApplicationConfig, ErrorHandler, provideZoneChangeDetection } from '@angular/core';
import { provideHttpClient, withXhr } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { BugseeErrorHandler } from '@bugsee/angular';

import { routes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(routes),
    // Deliberately `withXhr()` — since Angular 21 the DEFAULT HttpClient backend is `FetchBackend`, so XHR
    // must be requested explicitly: `HttpXhrBackend` rides on native `XMLHttpRequest`. This is a DIFFERENT
    // capture code path from `fetch()`: every expense/approval CRUD call in this app goes through HttpClient/XHR,
    // while the Scenario panel's S7 controls separately exercise raw `fetch` too.
    provideHttpClient(withXhr()),
    // @bugsee/angular's documented primary wiring: replaces Angular's ErrorHandler, reporting every
    // uncaught error (component render, lifecycle hook, event handler, RxJS pipeline) to Bugsee and
    // then delegating to Angular's own default behavior (console.error) so nothing is silently lost.
    { provide: ErrorHandler, useClass: BugseeErrorHandler },
  ],
};

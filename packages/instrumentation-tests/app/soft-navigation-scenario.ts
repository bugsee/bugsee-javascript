// The page script of `test/soft-navigation.browser.e2e.ts` (#510): the real `@bugsee/bugsee` browser launch plus a
// tiny `history.pushState` router. Clicking `#go-*` pushes the URL and renders new content in the same turn, which
// is what Chrome's soft-navigation heuristics look for.
import { launch } from '@bugsee/bugsee';

interface Win extends Window {
  __E2E_COLLECTOR__?: string;
  __sdkErrors: string[];
  __ready?: boolean;
}

const w = window as unknown as Win;
w.__sdkErrors = [];

function route(path: string): void {
  history.pushState({}, '', path);
  const view = document.getElementById('view') as HTMLElement;
  view.textContent = `Route ${path} `.repeat(30);
}

(async () => {
  await launch('e2e-app-token', {
    endpoint: w.__E2E_COLLECTOR__ as string,
    appVersion: '1.2.3',
    appBuild: '42',
    replay: false,
    persist: false,
    recover: false,
    performanceUploadMode: 'realtime',
    onError: (error: unknown) => w.__sdkErrors.push(String(error)),
  } as Parameters<typeof launch>[1]);
  document.body.innerHTML =
    '<button id="go-a">a</button><button id="go-b">b</button><div id="view"></div>';
  (document.getElementById('go-a') as HTMLElement).onclick = () => route('/route-a?token=secret1');
  (document.getElementById('go-b') as HTMLElement).onclick = () => route('/route-b');
  w.__ready = true;
})();

// The page `legacy-marker.browser.e2e.ts` runs in a REAL browser. Before the SDK launches, it leaves in IndexedDB what a DEAD tab of an
// older SDK (origin/main) left: a bundle STAGED in the durable queue under the id its `before` returned (`order:42`, no plain token) and
// the incident's report marker under that same key. Then it launches the real `@bugsee/browser` with persistence, whose recovery re-keys
// the marker (the old key kept as `supersedes`) and replays the staged bundle: the incident must be uploaded ONCE, not by both legs.
import { launch } from '@bugsee/browser';
import {
  coexistenceDatabaseName,
  createIdbBlobStore,
  makeInstanceId,
  markerDatabaseName,
} from '@bugsee/browser-utils';
import {
  assembleBundle,
  createReportingRequest,
  encodeRequestForMarker,
  serializeBundle,
} from '@bugsee/core';

interface E2EWindow extends Window {
  __E2E__: { state: 'running' | 'done' | 'failed'; error?: string; sdkErrors: string[] };
  __E2E_COLLECTOR__?: string;
  __E2E_SETTLE__?: () => Promise<void>;
}
const w = window as unknown as E2EWindow;
const bridge: E2EWindow['__E2E__'] = { state: 'running', sdkErrors: [] };
w.__E2E__ = bridge;

const TOKEN = 'e2e-app-token';
const LEGACY_ID = 'order:42';
const STAGED_SUMMARY = 'order 42 (staged by the dead tab)'; // the test asserts this text

async function seedDeadTab(): Promise<void> {
  const dead = makeInstanceId(); // no tab holds its lock: dead
  const request = createReportingRequest({
    source: { type: 'crash', mechanism: 'uncaught' },
    id: LEGACY_ID,
    summary: STAGED_SUMMARY,
  });
  const environment = {
    platform: { type: 'web' as const, version: '1' },
    runtime: { type: 'web' as const, version: '' },
    sdk: { version: '0.0.0', type: 'javascript' as const },
  };
  const bundle = assembleBundle(request, new Map(), {
    appToken: TOKEN,
    environment,
    attributes: {},
    clock: { wallNow: () => Date.now(), monotonicNow: () => performance.now() },
  });
  await createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOKEN) }).put(
    `${dead}/staged-1`,
    serializeBundle({ ...bundle, reportId: LEGACY_ID }),
  );
  await createIdbBlobStore({ databaseName: markerDatabaseName(TOKEN), storeName: 'markers' }).put(
    `${dead}/${LEGACY_ID}`,
    new TextEncoder().encode(
      JSON.stringify({
        generation: 9,
        request: encodeRequestForMarker(request),
        attributes: {},
        userIdentifier: null,
      }),
    ),
  );
}

async function main(): Promise<void> {
  const endpoint = w.__E2E_COLLECTOR__;
  if (endpoint === undefined || endpoint === '') throw new Error('__E2E_COLLECTOR__ is not set');
  await seedDeadTab();
  const client = await launch(TOKEN, {
    endpoint,
    appVersion: '1.0.0',
    appBuild: '1',
    persist: true,
    onError: (e: unknown) => bridge.sdkErrors.push(String(e)),
  });
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 800)); // let the launch recovery run
    await client.flush();
  };
  w.__E2E_SETTLE__ = settle;
  await settle();
}

main().then(
  () => {
    bridge.state = 'done';
  },
  (err: unknown) => {
    bridge.error = String(err);
    bridge.state = 'failed';
  },
);

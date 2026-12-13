import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { deriveBuildUuid } from '@bugsee/bundler-plugin-core';
import { JSONParse, JSONStringify } from '@bugsee/util';

/**
 * A mock collector for what a BUILD sends (not what a running app sends): the build registrations
 * (`POST /apps/<token>/builds`) and the source-map uploads (`POST /apps/<token>/symbols`). Source-map uploads
 * are answered "already have it", so they succeed without a backend; registrations get the id the CLI wants.
 * Used by the per-framework registration e2es (#412), where the count of registrations is the assertion.
 */
export interface BuildCollector {
  /** API origin to pass as the plugin's `endpoint`. */
  url: string;
  /** Parsed registration payloads, in arrival order. */
  builds: Array<Record<string, unknown>>;
  /** How many source-map uploads (`/symbols`) arrived. */
  symbolUploads: number;
  /** The debug-id (`uuid`) of every source-map upload, in arrival order. */
  symbolIds: string[];
  /** Forget everything seen so far (between builds in one file). */
  reset: () => void;
  close: () => Promise<void>;
}

export async function startBuildCollector(): Promise<BuildCollector> {
  const collector: BuildCollector = {
    url: '',
    builds: [],
    symbolUploads: 0,
    symbolIds: [],
    reset: () => {
      collector.builds.length = 0;
      collector.symbolUploads = 0;
      collector.symbolIds.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/builds') === true) {
        collector.builds.push(JSONParse(Buffer.concat(chunks).toString('utf8')));
        res.end(JSONStringify({ ok: true, result: { build_id: 'e2e-build' } }));
        return;
      }
      if (req.url?.endsWith('/symbols') === true) {
        collector.symbolUploads += 1;
        try {
          const id = (JSONParse(Buffer.concat(chunks).toString('utf8')) as { uuid?: unknown }).uuid;
          if (typeof id === 'string') collector.symbolIds.push(id);
        } catch {
          // not JSON: counted above, no id to record
        }
      }
      res.end(
        JSONStringify({ ok: false, error: { type: 'DuplicateSymbolsFoundError', code: 16004 } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  collector.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return collector;
}

/** Every `//# debugId=` stamped into a `.js`/`.mjs` file under `dir` (the bundles keep it after their maps are deleted). */
export function debugIdsIn(dir: string, exclude?: RegExp): string[] {
  const ids: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      ids.push(...debugIdsIn(full, exclude));
    } else if (/\.[cm]?js$/.test(entry.name) && exclude?.test(entry.name) !== true) {
      const id = /\/\/# debugId=([0-9a-f-]{36})/i.exec(readFileSync(full, 'utf8'))?.[1];
      if (id !== undefined) ids.push(id);
    }
  }
  return ids;
}

/**
 * The uuid the build record of the output in `clientDir` has: derived from that directory's debug-ids and the
 * registered payload's own identity. Asserting the registered uuid equals it proves the record is the CLIENT
 * output's (client-first), not another output's of the same lineup.
 */
export function clientBuildUuid(
  clientDir: string,
  payload: Record<string, unknown>,
  /** Files written into the directory AFTER the registered output (a service worker). */
  exclude?: RegExp,
): string {
  return deriveBuildUuid(debugIdsIn(clientDir, exclude), {
    packageId: payload.package_id as string | undefined,
    version: payload.version as string,
    build: payload.build as string,
    configuration: (payload.build_configuration as string | undefined) ?? '',
  });
}

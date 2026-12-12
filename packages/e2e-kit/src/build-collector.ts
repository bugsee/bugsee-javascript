import { createServer, type Server } from 'node:http';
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
  /** Forget everything seen so far (between builds in one file). */
  reset: () => void;
  close: () => Promise<void>;
}

export async function startBuildCollector(): Promise<BuildCollector> {
  const collector: BuildCollector = {
    url: '',
    builds: [],
    symbolUploads: 0,
    reset: () => {
      collector.builds.length = 0;
      collector.symbolUploads = 0;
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

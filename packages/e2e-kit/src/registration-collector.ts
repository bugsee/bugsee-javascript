// A mock collector for the BUILD side: records the `POST /v2/apps/<token>/builds` registration (with its
// `build_metadata`) that the real bugsee-cli sends, and answers every source-map upload "already have it" so a
// build runs through without a backend.
import { createServer, type Server } from 'node:http';
import { JSONParse, JSONStringify } from '@bugsee/util';

export interface BuildRegistration {
  build_metadata?: Record<string, string>;
}

export interface RegistrationCollector {
  endpoint: string;
  registrations: BuildRegistration[];
  close(): Promise<void>;
}

export async function startRegistrationCollector(): Promise<RegistrationCollector> {
  const registrations: BuildRegistration[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (/\/builds$/.test(req.url ?? '')) {
        registrations.push(JSONParse(Buffer.concat(chunks).toString('utf8')) as BuildRegistration);
        res.end(JSONStringify({ ok: true, result: { build_id: 'b-1' } }));
        return;
      }
      res.end(
        JSONStringify({ ok: false, error: { type: 'DuplicateSymbolsFoundError', code: 16004 } }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    registrations,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

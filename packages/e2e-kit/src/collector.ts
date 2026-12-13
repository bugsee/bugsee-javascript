// A mock Bugsee collector — the upload destination the instrumentation app's real transport talks to.
// It implements just enough of the control plane (session → issue → signed PUT) for the SDK's upload
// pipeline to deliver a bundle, plus an /echo endpoint the app fetches so the network interceptor has a
// real outgoing request to capture. Runs IN the test (runner) process; the app runs in a separate
// node/bun process and reaches it over loopback HTTP — so the captured uploads ARE the assertion
// channel (no IPC needed).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
// Validated against the SAME schema file shipped from @bugsee/protocol (the wire-contract package), so
// the harness and the contract cannot drift. Mirrors how webview-conformance.e2e.ts consumes
// packages/webview/bridge-protocol.schema.json.
import uploadContract from '@bugsee/protocol/upload-contract.schema.json' with { type: 'json' };
import { JSONParse, JSONStringify, strFromU8, unzipSync } from '@bugsee/util';
import { Ajv, type ValidateFunction } from 'ajv';

// Compiled once. `strict: false` because the schema uses `definitions` + a top-level oneOf purely as a
// container; we validate against the named definitions individually.
const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addSchema(uploadContract, 'upload-contract');
const validator = (name: string): ValidateFunction =>
  ajv.getSchema(`upload-contract#/definitions/${name}`) as ValidateFunction;

/**
 * What the collector's own validator says about `value` as the named upload-contract definition (`requestJson`, `manifestJson`, …):
 * one `<path> <message>` line per error, empty when it is valid. For a harness that checks a bundle it assembled without uploading it.
 */
export function contractErrors(definition: string, value: unknown): string[] {
  const validate = validator(definition);
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message}`);
}

/** One captured signed-PUT upload: the issue it belongs to + the raw bundle (zip) bytes. */
export interface CapturedUpload {
  issueId: string;
  body: Uint8Array;
}

/** A contract violation observed by the collector: which envelope, and what ajv said. */
export interface ContractViolation {
  /** Which payload failed: an API envelope, or one of the bundle's own files. */
  where:
    | 'session'
    | 'issue'
    | 'manifest'
    | 'request.json'
    | 'logs.json'
    | 'network.json'
    | 'events.json';
  errors: string;
}

export interface MockCollector {
  /** API origin the SDK is pointed at (no trailing slash). */
  url: string;
  /** Parsed POST /v2/sessions bodies (the environment envelope). */
  sessions: Array<Record<string, unknown>>;
  /** Parsed POST /v2/issues bodies (the report metadata). */
  issues: Array<Record<string, unknown>>;
  /** Captured signed-PUT bundles, in arrival order. */
  uploads: CapturedUpload[];
  /** How many times the app hit /echo (the captured outgoing request). */
  echoHits: number;
  /** The request headers of each /echo hit (so a test can assert injected traceparent/tracestate). */
  echoHeaders: Array<Record<string, string | string[] | undefined>>;
  /**
   * Performance transactions posted to `/v2/performance/transactions`, flattened across batches.
   *
   * The mock had no such route, so every batch 404'd into `onError` and no harness could see APM data at
   * all — the SDK's transactions were the one payload nothing verified. The OTel consume bridge feeds
   * this same endpoint, so it is also how a consumed OTel span becomes visible.
   */
  transactions: Array<Record<string, unknown>>;
  /** OTLP/HTTP-JSON export requests posted to `/v1/traces` (the produce-direction tee). */
  otlpTraces: Array<Record<string, unknown>>;
  /**
   * Every envelope that failed schema validation, in arrival order. The collector RECORDS rather than
   * rejects, so a contract break shows up as a readable test failure instead of an opaque upload error
   * mid-scenario. Assert it is empty — `assertNoContractViolations` does exactly that.
   */
  violations: ContractViolation[];
  /**
   * Resolve once no request (other than a CORS preflight) has reached the collector for `quietMs`, or after
   * `maxMs` at the latest. Lets a test assert a FINAL count (issues/uploads) after the SDK has gone quiet,
   * so a late extra report fails deterministically instead of slipping past a passing run.
   */
  waitUntilQuiet: (quietMs: number, maxMs: number) => Promise<void>;
  close: () => Promise<void>;
}

const readBody = (req: IncomingMessage): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });

// The REAL collector wraps every /v2 response: `{ ok: true, result }` on success, `{ ok: false, error }`
// on failure — and a failure arrives with HTTP 200. This mock used to answer with a flat body carrying
// camelCase ids, which was the SDK's (wrong) assumption rather than the server's contract, so the e2e
// suite could never catch the mismatch. Verified against apidev.bugsee.com and against the appserver's
// `app.utils.js` success()/error().
const envelope = (result: unknown): unknown => ({ ok: true, result });

/**
 * The CORS headers the REAL collector must send, because the browser SDK is always cross-origin with the
 * page that loaded it — a customer's app runs on their domain and uploads to Bugsee's.
 *
 * The mock did not send them, which meant no harness could ever drive the SDK from a real browser: the
 * very first upload fails at the preflight with an opaque "Failed to fetch". Every browser-tier suite ran
 * under jsdom, where fetch enforces no same-origin policy, so the gap was invisible until a real Chromium
 * was pointed at this server.
 */
const corsHeaders = (): Record<string, string> => ({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': '*',
  'access-control-max-age': '600',
});

const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
  const body = Buffer.from(JSONStringify(payload));
  res.writeHead(status, { 'content-type': 'application/json', ...corsHeaders() });
  res.end(body);
};

/** Start the mock collector on an ephemeral loopback port. */
export async function startMockCollector(): Promise<MockCollector> {
  const violations: ContractViolation[] = [];
  const check = (where: ContractViolation['where'], definition: string, value: unknown): void => {
    const validate = validator(definition);
    if (!validate(value)) {
      violations.push({ where, errors: JSONStringify(validate.errors, null, 2) });
    }
  };
  const sessions: Array<Record<string, unknown>> = [];
  const issues: Array<Record<string, unknown>> = [];
  const uploads: CapturedUpload[] = [];
  const echoHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const transactions: Array<Record<string, unknown>> = [];
  const otlpTraces: Array<Record<string, unknown>> = [];
  let echoHits = 0;
  let issueSeq = 0;
  // Maps an upload path (/upload/<n>) to the issueId we minted for it, so a captured PUT can be
  // attributed back to its issue.
  const issueByUploadPath = new Map<string, string>();

  let base = '';
  let lastRequestAt = Date.now();

  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';

    // Preflight. A cross-origin PUT, and a POST carrying `content-type: application/json`, are both
    // non-simple requests, so a real browser sends OPTIONS first and never issues the upload at all
    // unless it is answered.
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    lastRequestAt = Date.now();
    void (async () => {
      try {
        if (method === 'POST' && url.endsWith('/v2/sessions')) {
          const body = await readBody(req);
          const session = JSONParse(Buffer.from(body).toString('utf8')) as Record<string, unknown>;
          sessions.push(session);
          // The session body NESTS the envelope under `environment` — it is not the envelope itself.
          // (Verified against the real payload: an earlier version of this check validated the whole
          // body and reported a false "missing platform" violation.)
          if (session.environment !== undefined) {
            check('session', 'environmentEnvelope', session.environment);
          }
          sendJson(res, 200, envelope({ access_token: 'e2e-access-token' }));
          return;
        }
        if (method === 'POST' && url.endsWith('/v2/issues')) {
          const body = await readBody(req);
          const issue = JSONParse(Buffer.from(body).toString('utf8')) as Record<string, unknown>;
          issues.push(issue);
          check('issue', 'requestJson', issue);
          issueSeq += 1;
          const issueId = `i${issueSeq}`;
          const uploadPath = `/upload/${issueSeq}`;
          issueByUploadPath.set(uploadPath, issueId);
          sendJson(
            res,
            200,
            envelope({
              _id: issueId,
              issue_id: issueId,
              recording_id: `r${issueSeq}`,
              endpoint: `${base}${uploadPath}`,
            }),
          );
          return;
        }
        if (method === 'PUT' && url.startsWith('/upload/')) {
          const body = await readBody(req);
          uploads.push({ issueId: issueByUploadPath.get(url) ?? url, body });
          // Validate the bundle's own root JSON files. Wrapped: a malformed or unreadable bundle must be
          // recorded as a violation, never crash the collector mid-scenario.
          try {
            const files = unzipSync(body) as Record<string, Uint8Array>;
            const parse = (n: string): unknown =>
              files[n] === undefined ? undefined : JSONParse(strFromU8(files[n] as Uint8Array));
            const manifest = parse('manifest.json');
            if (manifest !== undefined) check('manifest', 'manifestJson', manifest);
            const request = parse('request.json');
            if (request !== undefined) check('request.json', 'requestJson', request);
            // WAVE 3b.2 — the ENTRY payloads, not just the envelopes.
            //
            // Validating only manifest.json + request.json is how `logs.json` shipped `"level":"error"`
            // where the viewer reads a number: every envelope was well-formed, every bundle arrived, and
            // the one field that mattered was never described by any contract. These are the files that
            // carry the actual captured data, so they are the ones a permissive mock hides defects in.
            for (const [file, definition] of [
              ['logs.json', 'logsJson'],
              ['network.json', 'networkJson'],
              ['events.json', 'eventsJson'],
            ] as const) {
              const payload = parse(file);
              if (payload !== undefined) check(file, definition, payload);
            }
          } catch (err) {
            violations.push({ where: 'manifest', errors: `unreadable bundle: ${String(err)}` });
          }
          res.writeHead(200, corsHeaders());
          res.end();
          return;
        }
        if (method === 'POST' && url.endsWith('/v2/performance/transactions')) {
          const body = await readBody(req);
          const batch = JSONParse(Buffer.from(body).toString('utf8')) as {
            transactions?: Array<Record<string, unknown>>;
          };
          transactions.push(...(batch.transactions ?? []));
          sendJson(res, 200, envelope({ accepted: batch.transactions?.length ?? 0 }));
          return;
        }
        if (method === 'POST' && url.endsWith('/v1/traces')) {
          // OTLP/HTTP-JSON. A real collector answers with an (empty) ExportTraceServiceResponse.
          const body = await readBody(req);
          otlpTraces.push(JSONParse(Buffer.from(body).toString('utf8')) as Record<string, unknown>);
          sendJson(res, 200, {});
          return;
        }
        if (url.startsWith('/echo')) {
          echoHits += 1;
          echoHeaders.push({ ...req.headers }); // captures any injected traceparent/tracestate
          sendJson(res, 200, { ok: true, ts: 'e2e' });
          return;
        }
        res.writeHead(404, corsHeaders());
        res.end();
      } catch (err) {
        // The detail goes to the harness's stderr, not back to the client: the response is a fixed
        // plain-text line, so nothing derived from the request (or an error's stack) is reflected.
        console.error('[e2e-kit collector] request failed:', err);
        res.writeHead(500, { ...corsHeaders(), 'content-type': 'text/plain; charset=utf-8' });
        res.end('mock collector error');
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  return {
    url: base,
    sessions,
    issues,
    uploads,
    echoHeaders,
    transactions,
    otlpTraces,
    violations,
    get echoHits() {
      return echoHits;
    },
    waitUntilQuiet: async (quietMs, maxMs) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() - lastRequestAt < quietMs && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        // Force any keepalive sockets (the app's global fetch pools them) closed so close() resolves
        // promptly instead of waiting on a lingering connection up to the vitest hook timeout.
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

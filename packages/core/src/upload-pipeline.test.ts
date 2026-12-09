import type { EnvironmentEnvelope, RequestJson } from '@bugsee/protocol';
import type { AccessToken, IssueId, RecordingId } from '@bugsee/types';
import { createDeferred, strToU8 } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBugseeApi } from './bugsee-api';
import { createMemoryBody } from './bundle-body';
import { BugseeError } from './errors';
import type {
  BugseeApi,
  Bundle,
  BundleUploader,
  IssueCreateResult,
  PutBundleOptions,
  PutResult,
} from './transport';
import {
  createUploadPipeline,
  type PipelineOutcome,
  QUEUE_OVERFLOW_CODE,
  type UploadPipelineOptions,
} from './upload-pipeline';

const env: EnvironmentEnvelope = {
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0.0.0', type: 'javascript' },
};
const request: RequestJson = {
  type: 'error',
  summary: 's',
  severity: 3,
  source: { type: 'crash', mechanism: 'uncaught' },
  created_on: 'x',
  environment: env,
};
const bundle: Bundle = { request, body: new Uint8Array([1, 2, 3]), fileName: 'a.bundle.zip' };
const issue: IssueCreateResult = {
  endpoint: 'https://put/1',
  issueId: 'i1' as IssueId,
  recordingId: 'r1' as RecordingId,
};

function fakeApi(over: Partial<BugseeApi> = {}): BugseeApi {
  return {
    sessionId: 'sess',
    ensureSession: vi.fn(async () => 'tok' as AccessToken),
    createIssue: vi.fn(async () => issue),
    renewUpload: vi.fn(async () => ({ ...issue, endpoint: 'https://put/2' })),
    invalidateSession: vi.fn(),
    notify: vi.fn(async () => ({ outcome: 'sent' as const })),
    ...over,
  };
}
function fakeUploader(put: BundleUploader['putBundle']): BundleUploader {
  return { putBundle: put };
}

// Fast, deterministic deps; individual tests omit one to exercise the corresponding default.
function deps(over: Partial<UploadPipelineOptions>): UploadPipelineOptions {
  return {
    api: fakeApi(),
    uploader: fakeUploader(vi.fn(async () => ({ ok: true }) as PutResult)),
    sha256: async () => 'deadbeef',
    sleep: async () => {},
    computeDelay: () => 0,
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createUploadPipeline — happy path', () => {
  it('runs ensureSession → createIssue → putBundle and returns the ids', async () => {
    const api = fakeApi();
    const result = await createUploadPipeline(deps({ api })).enqueue(bundle);
    expect(result).toEqual({ ok: true, issueId: issue.issueId, recordingId: issue.recordingId });
    expect(api.ensureSession).toHaveBeenCalledWith(env);
    expect(api.createIssue).toHaveBeenCalledWith(request);
  });

  it('puts to the signed endpoint with content length, checksum and file name', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue(bundle);
    expect(put).toHaveBeenCalledWith('https://put/1', bundle.body, {
      contentLength: 3,
      checksumSha256: 'deadbeef',
      fileName: 'a.bundle.zip',
    });
  });

  it('uploads a BundleBody: its size is the content length, its bytes are hashed, and the body itself is PUT', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const sha256 = vi.fn(async () => 'cafe');
    const body = createMemoryBody([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]);
    await createUploadPipeline(deps({ uploader: fakeUploader(put), sha256 })).enqueue({
      ...bundle,
      body,
    });
    expect(Array.from((sha256.mock.calls[0] as unknown as [Uint8Array])[0])).toEqual([
      1, 2, 3, 4, 5,
    ]);
    const [, sent, options] = put.mock.calls[0] as unknown as [string, unknown, PutBundleOptions];
    expect(sent).toBe(body);
    expect(options).toEqual({ contentLength: 5, checksumSha256: 'cafe', fileName: 'a.bundle.zip' });
  });

  it('a body that is not held in memory is uploaded by its size and left unhashed (never materialized)', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const sha256 = vi.fn(async () => 'cafe');
    const bytes = vi.fn(async () => new Uint8Array([9]));
    const body = {
      ...createMemoryBody([new Uint8Array([1, 2, 3, 4])]),
      peek: () => undefined,
      bytes,
    };
    await createUploadPipeline(deps({ uploader: fakeUploader(put), sha256 })).enqueue({
      ...bundle,
      body,
    });
    expect(sha256).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect((put.mock.calls[0] as unknown as [string, unknown, PutBundleOptions])[2]).toEqual({
      contentLength: 4,
      fileName: 'a.bundle.zip',
    });
  });

  it('a body that is not in memory is hashed by sha256Stream (incrementally) when one is given', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const sha256 = vi.fn(async () => 'one-shot');
    const seen: number[] = [];
    const sha256Stream = vi.fn(async (chunks: AsyncIterable<Uint8Array>) => {
      for await (const chunk of chunks) seen.push(...chunk);
      return 'streamed';
    });
    const base = createMemoryBody([new Uint8Array([1, 2]), new Uint8Array([3])]);
    const bytes = vi.fn(base.bytes);
    const body = { ...base, peek: () => undefined, bytes };
    await createUploadPipeline(deps({ uploader: fakeUploader(put), sha256, sha256Stream })).enqueue(
      {
        ...bundle,
        body,
      },
    );
    expect(seen).toEqual([1, 2, 3]);
    expect(sha256).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect((put.mock.calls[0] as unknown as [string, unknown, PutBundleOptions])[2]).toMatchObject({
      checksumSha256: 'streamed',
    });
  });

  it('an in-memory body still uses the one-shot digest even when sha256Stream exists', async () => {
    const sha256 = vi.fn(async () => 'one-shot');
    const sha256Stream = vi.fn(async () => 'streamed');
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    await createUploadPipeline(deps({ uploader: fakeUploader(put), sha256, sha256Stream })).enqueue(
      {
        ...bundle,
        body: createMemoryBody([new Uint8Array([1])]),
      },
    );
    expect(sha256).toHaveBeenCalledTimes(1);
    expect(sha256Stream).not.toHaveBeenCalled();
  });

  it('a streaming digest that fails uploads without a checksum rather than failing the upload', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const body = { ...createMemoryBody([new Uint8Array([1])]), peek: () => undefined };
    const result = await createUploadPipeline(
      deps({
        uploader: fakeUploader(put),
        sha256Stream: () => Promise.reject(new Error('hash failed')),
      }),
    ).enqueue({ ...bundle, body });
    expect(result.ok).toBe(true);
    expect((put.mock.calls[0] as unknown as [string, unknown, PutBundleOptions])[2]).toEqual({
      contentLength: 1,
      fileName: 'a.bundle.zip',
    });
  });

  it('a body that cannot be read fails the upload (no throw, nothing created on the collector), retryable', async () => {
    const api = fakeApi();
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const unreadable = {
      ...createMemoryBody([new Uint8Array([1])]),
      ready: () => Promise.reject(new Error('temp file gone')),
    };
    const result = await createUploadPipeline(deps({ api, uploader: fakeUploader(put) })).enqueue({
      ...bundle,
      body: unreadable,
    });
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('permanent');
    expect((result as { error: Error }).error.message).toBe('bundle body could not be read');
    expect(api.createIssue).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('an unreadable body records one drop and frees its slot for the next upload', async () => {
    const outcomes: unknown[] = [];
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const pipeline = createUploadPipeline(
      deps({
        uploader: fakeUploader(put),
        bufferSize: 1,
        onOutcome: (o) => outcomes.push(o),
      }),
    );
    const bad = pipeline.enqueue({
      ...bundle,
      body: {
        ...createMemoryBody([new Uint8Array([1])]),
        ready: () => Promise.reject(new Error('x')),
      },
    });
    const next = pipeline.enqueue(bundle); // waits behind the failing one (bufferSize 1)
    expect((await bad).ok).toBe(false);
    expect((await next).ok).toBe(true);
    expect(outcomes).toContainEqual({ kind: 'drop', category: 'issue', reason: 'upload_failed' });
    expect(outcomes.filter((o) => (o as { kind: string }).kind === 'drop')).toHaveLength(1);
  });

  it('passes a BugseeError from an unreadable body through as it is, and wraps anything else with its cause', async () => {
    const mk = (reason: unknown) =>
      createUploadPipeline(deps({})).enqueue({
        ...bundle,
        body: { ...createMemoryBody([new Uint8Array([1])]), ready: () => Promise.reject(reason) },
      });
    const own = new BugseeError('disk', 0);
    expect((await mk(own)) as { error: unknown }).toMatchObject({ error: own });
    const cause = new Error('raw');
    const wrapped = (await mk(cause)) as { error: BugseeError };
    expect(wrapped.error).toBeInstanceOf(BugseeError);
    expect(wrapped.error.cause).toBe(cause);
  });

  it("declares the body's own size as the content length (the body is the authority)", async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const liar = { ...createMemoryBody([new Uint8Array([1, 2, 3])]), size: 99 };
    await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue({
      ...bundle,
      body: liar,
    });
    expect((put.mock.calls[0] as unknown as [string, unknown, PutBundleOptions])[2]).toMatchObject({
      contentLength: 99,
    });
  });

  it('computes the checksum BEFORE creating the issue', async () => {
    // Issue-create is the step that leaves a record on the collector, so everything that can fail locally
    // runs first — and iOS sends `bundle_sha256` IN the issue-create body, which needs the digest by then.
    const order: string[] = [];
    const api = fakeApi();
    api.ensureSession = vi.fn(async () => {
      order.push('session');
      return 'tok' as AccessToken;
    });
    api.createIssue = vi.fn(async () => {
      order.push('issue');
      return issue;
    });
    await createUploadPipeline(
      deps({
        api,
        sha256: async () => {
          order.push('sha256');
          return 'deadbeef';
        },
      }),
    ).enqueue(bundle);
    expect(order).toEqual(['sha256', 'session', 'issue']);
  });

  it('reports a success outcome under the hinted category', async () => {
    const outcomes: PipelineOutcome[] = [];
    await createUploadPipeline(deps({ onOutcome: (o) => outcomes.push(o) })).enqueue(bundle, {
      category: 'performance',
    });
    expect(outcomes).toEqual([{ kind: 'success', category: 'performance' }]);
  });

  it('defaults the outcome category to "issue"', async () => {
    const outcomes: PipelineOutcome[] = [];
    await createUploadPipeline(deps({ onOutcome: (o) => outcomes.push(o) })).enqueue(bundle);
    expect(outcomes).toEqual([{ kind: 'success', category: 'issue' }]);
  });

  it('uses the real SHA-256 of the body when no sha256 is injected', async () => {
    const put = vi.fn<BundleUploader['putBundle']>(async () => ({ ok: true }));
    const { sha256: _omit, ...rest } = deps({ uploader: fakeUploader(put) });
    await createUploadPipeline(rest).enqueue(bundle);
    const checksum = (put.mock.calls[0]?.[2] as { checksumSha256: string }).checksumSha256;
    // sha256([1,2,3]) — pinned by value: the default digest must be a correct SHA-256, not just 64 hex chars.
    expect(checksum).toBe('039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81');
  });
});

// The default digest is WebCrypto-only (@bugsee/util has no node:crypto fallback any more), so on a runtime
// without `crypto.subtle` — an insecure browser context, or Node 18 whose platform did not inject a digest —
// the checksum REJECTS. Nothing sends the checksum today (bundle-uploader.ts omits the header), so it must
// never decide whether an incident uploads: failing here left a bundle that could NEVER upload on that
// runtime, and — because the issue was created first — an empty issue on the collector at every launch.
describe('createUploadPipeline — default digest on a runtime without WebCrypto', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uploads without a checksum, creating exactly one issue', async () => {
    vi.stubGlobal('crypto', undefined);
    const api = fakeApi();
    const put = vi.fn<BundleUploader['putBundle']>(async () => ({ ok: true }));
    const outcomes: PipelineOutcome[] = [];
    const { sha256: _omit, ...rest } = deps({
      api,
      uploader: fakeUploader(put),
      onOutcome: (o) => outcomes.push(o),
    });
    const result = await createUploadPipeline(rest).enqueue(bundle);
    expect(result).toEqual({ ok: true, issueId: issue.issueId, recordingId: issue.recordingId });
    expect(api.createIssue).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    const options = put.mock.calls[0]?.[2];
    expect(options).toEqual({ contentLength: 3, fileName: 'a.bundle.zip' });
    expect(options).not.toHaveProperty('checksumSha256');
    expect(outcomes).toEqual([{ kind: 'success', category: 'issue' }]);
  });

  it('uploads normally when the platform injects a digest in its place', async () => {
    vi.stubGlobal('crypto', undefined);
    const put = vi.fn<BundleUploader['putBundle']>(async () => ({ ok: true }));
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put), sha256: async () => 'injected' }),
    ).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect((put.mock.calls[0]?.[2] as { checksumSha256: string }).checksumSha256).toBe('injected');
  });
});

describe('createUploadPipeline — 403 renew', () => {
  it('renews the signed url on 403 and retries the PUT against the new endpoint', async () => {
    const api = fakeApi();
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 403, retryable: false })
      .mockResolvedValueOnce({ ok: true });
    const result = await createUploadPipeline(deps({ api, uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.ok).toBe(true);
    expect(api.renewUpload).toHaveBeenCalledWith(request, issue.issueId, issue.recordingId);
    expect(put.mock.calls[1]?.[0]).toBe('https://put/2');
  });

  it('fails if renewUpload rejects', async () => {
    const api = fakeApi({ renewUpload: vi.fn(async () => Promise.reject(new Error('nope'))) });
    const put = vi.fn(async () => ({ ok: false, status: 403, retryable: false }) as PutResult);
    const result = await createUploadPipeline(deps({ api, uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.ok).toBe(false);
  });

  it('preserves a BugseeError thrown by renewUpload', async () => {
    const boom = new BugseeError('renew bad', 403);
    const api = fakeApi({ renewUpload: vi.fn(async () => Promise.reject(boom)) });
    const put = vi.fn(async () => ({ ok: false, status: 403, retryable: false }) as PutResult);
    const result = await createUploadPipeline(deps({ api, uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.error).toBe(boom);
  });

  it('renews only once: a second 403 after renewing gives up with renew_failed', async () => {
    const api = fakeApi();
    const outcomes: PipelineOutcome[] = [];
    const put = vi.fn(async () => ({ ok: false, status: 403, retryable: false }) as PutResult);
    const result = await createUploadPipeline(
      deps({ api, uploader: fakeUploader(put), onOutcome: (o) => outcomes.push(o) }),
    ).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(403);
    expect(api.renewUpload).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(2); // initial + one post-renew retry
    expect(outcomes).toContainEqual({ kind: 'drop', category: 'issue', reason: 'renew_failed' });
  });

  it('reports the renew_failed reason when renewUpload itself rejects', async () => {
    const outcomes: PipelineOutcome[] = [];
    const api = fakeApi({ renewUpload: vi.fn(async () => Promise.reject(new Error('nope'))) });
    const put = vi.fn(async () => ({ ok: false, status: 403, retryable: false }) as PutResult);
    await createUploadPipeline(
      deps({ api, uploader: fakeUploader(put), onOutcome: (o) => outcomes.push(o) }),
    ).enqueue(bundle);
    expect(outcomes).toContainEqual({ kind: 'drop', category: 'issue', reason: 'renew_failed' });
  });
});

describe('createUploadPipeline — retries', () => {
  it('retries a retryable PUT failure with backoff, then succeeds', async () => {
    const sleep = vi.fn(async () => {});
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put), sleep, computeDelay: (n) => n * 100 }),
    ).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(100);
  });

  it('gives up after maxRetries retryable PUT failures', async () => {
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put), maxRetries: 2 }),
    ).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(503);
    expect(put).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  // WAVE 6.4 — `permanent` is what lets the DURABLE queue tell a refusal from an outage. Getting it wrong
  // in either direction is a data-loss bug: too eager and the SDK deletes the reports collected while the
  // network was down (the case the durable queue exists for); too lax and a refused bundle is re-uploaded
  // at every launch forever. Android draws the same line — CommunicationErrorClassifier.java:14-33 treats
  // every non-401/408/425/429 4xx as PERMANENT and 5xx as TRANSIENT.
  it('marks a NON-RETRYABLE status permanent', async () => {
    const put = vi.fn(async () => ({ ok: false, status: 400, retryable: false }) as PutResult);
    const result = await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.permanent).toBe(true);
  });

  it('does NOT mark an exhausted retry budget permanent — those bundles must survive to the next launch', async () => {
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put), maxRetries: 2 }),
    ).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(result.permanent).toBeFalsy();
  });

  it('does NOT mark a queue_overflow refusal permanent — that bundle was never attempted', async () => {
    const put = vi.fn(async () => new Promise<PutResult>(() => {})); // hangs, filling the buffer
    const pipeline = createUploadPipeline(
      deps({ uploader: fakeUploader(put), bufferSize: 1, maxWaiting: 0 }),
    );
    void pipeline.enqueue(bundle);
    const overflow = await pipeline.enqueue(bundle);
    expect(overflow.ok).toBe(false);
    expect(overflow.permanent).toBeFalsy(); // the durable copy must survive for the next launch
  });

  it('does not retry a non-retryable PUT failure', async () => {
    const put = vi.fn(async () => ({ ok: false, status: 400, retryable: false }) as PutResult);
    const result = await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.ok).toBe(false);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('invalidates the session and retries when an api call rejects, then succeeds', async () => {
    const ensureSession = vi
      .fn<BugseeApi['ensureSession']>()
      .mockRejectedValueOnce(new Error('401'))
      .mockResolvedValue('tok' as AccessToken);
    const api = fakeApi({ ensureSession });
    const result = await createUploadPipeline(deps({ api })).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect(api.invalidateSession).toHaveBeenCalledTimes(1);
    expect(ensureSession).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxRetries api rejections, invalidating each time', async () => {
    const api = fakeApi({ createIssue: vi.fn(async () => Promise.reject(new Error('5xx'))) });
    const result = await createUploadPipeline(deps({ api, maxRetries: 2 })).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(api.invalidateSession).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('preserves a BugseeError thrown by an api call', async () => {
    const boom = new BugseeError('bad', 418);
    const api = fakeApi({ createIssue: vi.fn(async () => Promise.reject(boom)) });
    const result = await createUploadPipeline(deps({ api, maxRetries: 0 })).enqueue(bundle);
    expect(result.error).toBe(boom);
    expect(result.error?.code).toBe(418);
  });

  // ── The control plane's TWO numeric namespaces ─────────────────────────────────────────────────
  //
  // An HTTP STATUS and the collector's OWN error code are different things that happen to be numbers.
  // This pipeline used to treat a 401 or a 403 out of `ensureSession` as "the app token is invalid",
  // which entered the client's kill state: capture and detection stopped, `launch()` a permanent no-op.
  // Two things were wrong with that.
  //
  //   1. `transport.ts` asserts, as the Android parity target, that 401 is RETRYABLE — and Android
  //      agrees: `BugseeCommunicationManager.java:614-635` treats it as session expiry and retries once.
  //      The app-token blacklist fires ONLY on the server error code KILL_SDK (`:776-781`), never on an
  //      HTTP status. So one bad minute at an edge proxy disabled the SDK until the process restarted.
  //   2. A `/v2/*` rejection arrives with HTTP **200** and its code in the BODY, and that code was being
  //      carried in the same field as a status — so a collector code that happened to read 403 was
  //      mistaken for an auth failure, and Android's real permanent codes (14019 InvalidAppToken, 11004
  //      ApplicationTypeMismatch, 99098 UnsupportedSdk, 99099 KILL_SDK) matched nothing and were retried
  //      at every launch for the life of the installation.
  //
  // The control plane is now classified by the COLLECTOR CODE alone (`classifyServerErrorCode`), and an
  // HTTP status on it is retried — which is the fail-safe direction and Android's own behaviour for the
  // session obtain (`sessionObtainFailureResponse`, `:770-792`).

  const sessionRejecting = (error: unknown) =>
    fakeApi({ ensureSession: vi.fn<BugseeApi['ensureSession']>().mockRejectedValue(error) });
  const collectorError = (serverCode: number) => new BugseeError('rejected', 0, { serverCode });

  it.each([
    401, 403,
  ])('RETRIES an HTTP %i from ensureSession instead of disabling the SDK', async (status) => {
    const api = sessionRejecting(new BugseeError('nope', status));
    const result = await createUploadPipeline(deps({ api, maxRetries: 3 })).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(result.error?.fatal).toBe(false); // NOT the kill state
    expect(result.permanent).toBeUndefined(); // …and the bundle is kept for the next launch
    expect(api.ensureSession).toHaveBeenCalledTimes(4); // initial + 3 retries
    expect(api.invalidateSession).toHaveBeenCalled();
  });

  it.each([
    401, 403, 500,
  ])('RETRIES collector code %i — a collector code is not an HTTP status', async (serverCode) => {
    const api = sessionRejecting(collectorError(serverCode));
    const result = await createUploadPipeline(deps({ api, maxRetries: 2 })).enqueue(bundle);
    expect(result.error?.fatal).toBe(false);
    expect(result.permanent).toBeUndefined();
    expect(api.ensureSession).toHaveBeenCalledTimes(3);
  });

  it.each([
    [14019, 'InvalidAppToken'],
    [11004, 'ApplicationTypeMismatch'],
    [99098, 'UnsupportedSdk'],
    [12003, 'SimilarCrashExists'],
  ])('drops the bundle PERMANENTLY on collector code %i (%s), without disabling the SDK', async (serverCode) => {
    const api = sessionRejecting(collectorError(serverCode));
    const result = await createUploadPipeline(deps({ api, maxRetries: 3 })).enqueue(bundle);
    expect(result.permanent).toBe(true); // the durable queue frees it instead of retrying forever
    expect(result.error?.fatal).toBe(false); // …but the SDK keeps running
    expect(api.ensureSession).toHaveBeenCalledTimes(1); // no retry — it can never be accepted
  });

  it('enters the kill state ONLY on KILL_SDK (99099), and drops the bundle with it', async () => {
    const api = sessionRejecting(collectorError(99099));
    const result = await createUploadPipeline(deps({ api, maxRetries: 3 })).enqueue(bundle);
    expect(result.error?.fatal).toBe(true);
    expect(result.permanent).toBe(true);
    expect(api.ensureSession).toHaveBeenCalledTimes(1);
  });

  it('re-mints the session on SessionNotFound (14002) and succeeds on the retry', async () => {
    const ensureSession = vi
      .fn<BugseeApi['ensureSession']>()
      .mockRejectedValueOnce(collectorError(14002))
      .mockResolvedValue('tok' as AccessToken);
    const api = fakeApi({ ensureSession });
    const result = await createUploadPipeline(deps({ api })).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect(api.invalidateSession).toHaveBeenCalledTimes(1);
  });

  it('retries ServerTooBusy (99013) rather than dropping the bundle', async () => {
    const api = sessionRejecting(collectorError(99013));
    const result = await createUploadPipeline(deps({ api, maxRetries: 2 })).enqueue(bundle);
    expect(result.permanent).toBeUndefined();
    expect(api.ensureSession).toHaveBeenCalledTimes(3);
  });

  it('reads ONLY `serverCode` as a collector verdict — a number in `code` is a STATUS', async () => {
    // `code` is where the HTTP status lives. Pointing the collector classifier at it would conflate the
    // two namespaces again, just in the opposite direction from the original defect: a transport status
    // would start deleting reports because it happened to match a collector code. Nothing but
    // `serverCode` is a verdict about the payload.
    const api = sessionRejecting(new BugseeError('nope', 14019)); // 14019 in the STATUS field
    const result = await createUploadPipeline(deps({ api, maxRetries: 2 })).enqueue(bundle);
    expect(result.permanent).toBeUndefined();
    expect(result.error?.fatal).toBe(false);
    expect(api.ensureSession).toHaveBeenCalledTimes(3); // retried, not dropped
  });

  it('retries an UNKNOWN collector code — a code we do not recognise must not delete a report', async () => {
    const api = sessionRejecting(collectorError(123_456));
    const result = await createUploadPipeline(deps({ api, maxRetries: 1 })).enqueue(bundle);
    expect(result.permanent).toBeUndefined();
    expect(api.ensureSession).toHaveBeenCalledTimes(2);
  });

  it('classifies a permanent collector code from createIssue too, not just from ensureSession', async () => {
    const createIssue = vi.fn<BugseeApi['createIssue']>().mockRejectedValue(collectorError(11004));
    const api = fakeApi({ createIssue });
    const result = await createUploadPipeline(deps({ api, maxRetries: 3 })).enqueue(bundle);
    expect(result.permanent).toBe(true);
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it('treats a 401 from createIssue (stale access token) as recoverable, not fatal', async () => {
    const createIssue = vi
      .fn<BugseeApi['createIssue']>()
      .mockRejectedValueOnce(new BugseeError('stale', 401))
      .mockResolvedValue(issue);
    const api = fakeApi({ createIssue });
    const result = await createUploadPipeline(deps({ api })).enqueue(bundle);
    expect(result.ok).toBe(true); // retried + recovered
    expect(api.invalidateSession).toHaveBeenCalledTimes(1);
    expect(createIssue).toHaveBeenCalledTimes(2);
  });

  it('does not treat a non-auth session failure (e.g. 500) as fatal', async () => {
    const ensureSession = vi
      .fn<BugseeApi['ensureSession']>()
      .mockRejectedValue(new BugseeError('server', 500));
    const api = fakeApi({ ensureSession });
    const result = await createUploadPipeline(deps({ api, maxRetries: 1 })).enqueue(bundle);
    expect(result.error?.fatal).toBe(false);
    expect(ensureSession).toHaveBeenCalledTimes(2); // retried (initial + 1)
  });

  it('uses computeBackoff by default when no computeDelay is injected', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const { computeDelay: _omit, ...rest } = deps({ uploader: fakeUploader(put), sleep });
    await createUploadPipeline(rest).enqueue(bundle);
    expect(sleep).toHaveBeenCalledTimes(1);
    const delay = sleep.mock.calls[0]?.[0] as number;
    expect(typeof delay).toBe('number');
    expect(delay).toBeGreaterThan(0);
  });

  it('uses a real setTimeout delay when no sleep is injected', async () => {
    vi.useFakeTimers();
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const { sleep: _omit, ...rest } = deps({ uploader: fakeUploader(put), computeDelay: () => 50 });
    const promise = createUploadPipeline(rest).enqueue(bundle);
    await vi.advanceTimersByTimeAsync(50);
    expect((await promise).ok).toBe(true);
  });
});

// Round 24 (item 7): the retry back-off held the event loop. A report the host survived, against an unreachable endpoint, kept the
// process alive ~70 s (3 back-offs of ~10, 20, 38 s) where uninstrumented it exits at once. A back-off now holds the process only while
// a hold is taken (the client takes one while a flush() / stop() caller awaits); otherwise its timer is unref'd (the durable queue
// keeps the bundle for the next launch). The pipeline's own flush takes none: stop(timeout) drains through an UNBOUNDED flush, which
// would keep the process alive after stop answered. Real timers: `hasRef()` is the property under test.
// Round 25: that holds only for a bundle the durable queue has PERSISTED (`hint.persisted`, set by the durable wrapper). One that
// exists only in this process's memory keeps its back-offs ref'd until it settles, as before round 24: unref'd, a report the host
// survived was lost when the first attempt failed and the process ended on its own.
describe('createUploadPipeline — the default back-off holds the process only while held (round 24)', () => {
  type Handle = { hasRef(): boolean };
  const persisted = { persisted: true } as const;
  // core is typed without node / DOM globals: reach the timer through a cast, as the implementation does
  const timerHost = globalThis as unknown as {
    setTimeout: (cb: () => void, ms?: number) => unknown;
  };
  const realSetTimeout = timerHost.setTimeout.bind(globalThis);
  const trackTimers = () => {
    const made: Array<{ ms: number; handle: Handle }> = [];
    vi.spyOn(timerHost, 'setTimeout').mockImplementation((cb: () => void, ms?: number) => {
      const handle = realSetTimeout(cb, ms);
      made.push({ ms: ms ?? 0, handle: handle as Handle });
      return handle;
    });
    return (ms: number) => made.filter((t) => t.ms === ms).map((t) => t.handle);
  };
  const failingThenOk = (failures: number) => {
    const put = vi.fn<BundleUploader['putBundle']>();
    for (let i = 0; i < failures; i += 1) {
      put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    }
    put.mockResolvedValue({ ok: true });
    return put;
  };
  const pipelineWith = (put: BundleUploader['putBundle'], delay: number) => {
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => delay,
    });
    return createUploadPipeline(rest);
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 1));
    }
  };
  afterEach(() => vi.restoreAllMocks());

  it('a persisted bundle’s back-off nobody awaits does not hold the process (unref), and still retries', async () => {
    const timers = trackTimers();
    const put = failingThenOk(1);
    const result = pipelineWith(put, 40).enqueue(bundle, persisted);
    await until(() => timers(40).length > 0);
    expect(timers(40)).toHaveLength(1);
    expect(timers(40)[0]?.hasRef()).toBe(false);
    expect((await result).ok).toBe(true); // an unref'd timer still fires while the process lives
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('a held pipeline: a pending back-off is held from the hold on, one started under it is born held, both let go on release', async () => {
    const timers = trackTimers();
    const put = failingThenOk(2);
    const pipeline = pipelineWith(put, 60);
    const result = pipeline.enqueue(bundle, persisted);
    await until(() => timers(60).length > 0);
    const first = timers(60)[0] as Handle;
    expect(first.hasRef()).toBe(false);
    const release = pipeline.hold?.() as () => void;
    expect(first.hasRef()).toBe(true);
    await until(() => timers(60).length > 1);
    const second = timers(60)[1] as Handle;
    expect(second.hasRef()).toBe(true);
    release();
    expect(second.hasRef()).toBe(false);
    expect((await result).ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(3);
  });

  it('the pipeline’s own flush holds nothing (bounded or not): the back-off stays unref’d', async () => {
    const timers = trackTimers();
    const pipeline = pipelineWith(failingThenOk(1), 300);
    const result = pipeline.enqueue(bundle, persisted);
    await until(() => timers(300).length > 0);
    const backoff = timers(300)[0] as Handle;
    const unbounded = pipeline.flush();
    expect(backoff.hasRef()).toBe(false);
    expect(await pipeline.flush(20)).toBe(false);
    expect(backoff.hasRef()).toBe(false);
    expect(await unbounded).toBe(true);
    expect((await result).ok).toBe(true);
  });

  it('a bounded flush whose drain wins leaves its deadline timer unref’d (it never holds the process to its end)', async () => {
    const timers = trackTimers();
    const pipeline = pipelineWith(failingThenOk(1), 10);
    void pipeline.enqueue(bundle, persisted);
    expect(await pipeline.flush(5_000)).toBe(true);
    expect(timers(5_000)).toHaveLength(1);
    expect(timers(5_000)[0]?.hasRef()).toBe(false);
  });

  it('hold(): the caller’s hold refs a pending back-off; its release lets it go (the client holds for a flush / stop caller)', async () => {
    const timers = trackTimers();
    const pipeline = pipelineWith(failingThenOk(1), 300);
    const result = pipeline.enqueue(bundle, persisted);
    await until(() => timers(300).length > 0);
    const backoff = timers(300)[0] as Handle;
    const release = pipeline.hold?.() as () => void;
    expect(backoff.hasRef()).toBe(true);
    const second = pipeline.hold?.() as () => void;
    release();
    expect(backoff.hasRef()).toBe(true); // counted: the second holder still holds
    second();
    expect(backoff.hasRef()).toBe(false);
    expect((await result).ok).toBe(true);
    const later = pipeline.hold?.() as () => void; // a back-off that has fired is forgotten: a later hold touches it no more
    expect(backoff.hasRef()).toBe(false);
    later();
  });

  it('a release is spent once: calling it again does not let go of another holder’s hold', async () => {
    const timers = trackTimers();
    const pipeline = pipelineWith(failingThenOk(1), 300);
    const result = pipeline.enqueue(bundle, persisted);
    await until(() => timers(300).length > 0);
    const backoff = timers(300)[0] as Handle;
    const mine = pipeline.hold?.() as () => void;
    const theirs = pipeline.hold?.() as () => void;
    mine();
    mine(); // spent: without the guard this would end `theirs` too
    expect(backoff.hasRef()).toBe(true);
    theirs();
    expect(backoff.hasRef()).toBe(false);
    expect((await result).ok).toBe(true);
  });

  // Round 25 (item 1): the report exists ONLY here — nothing redelivers it at a later launch.
  for (const [label, hint] of [
    ['no hint (no durable queue)', undefined],
    ['persisted: false (the durable write failed)', { persisted: false }],
  ] as const) {
    it(`a bundle with no durable copy — ${label} — holds the process through its back-offs until it settles`, async () => {
      const timers = trackTimers();
      const put = failingThenOk(2);
      const pipeline = pipelineWith(put, 50);
      const result = pipeline.enqueue(bundle, hint);
      await until(() => timers(50).length > 0);
      expect(timers(50)[0]?.hasRef()).toBe(true);
      await until(() => timers(50).length > 1);
      expect(timers(50)[1]?.hasRef()).toBe(true); // every back-off, not just the first
      expect((await result).ok).toBe(true);
      expect(put).toHaveBeenCalledTimes(3);
      // settled ⇒ its hold is gone: a persisted bundle's back-off afterwards holds nothing
      put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
      const later = pipeline.enqueue(bundle, persisted);
      await until(() => timers(50).length > 2);
      expect(timers(50)[2]?.hasRef()).toBe(false);
      expect((await later).ok).toBe(true);
    });
  }

  it('a memory-only bundle that FAILS for good also lets go of its hold once it settles', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    put.mockResolvedValue({ ok: false, status: 503, retryable: true });
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => 15,
      maxRetries: 1,
    });
    const pipeline = createUploadPipeline(rest);
    expect((await pipeline.enqueue(bundle)).ok).toBe(false);
    expect(timers(15)[0]?.hasRef()).toBe(true);
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValueOnce({ ok: true });
    const later = pipeline.enqueue(bundle, persisted);
    await until(() => timers(15).length > 1);
    expect(timers(15)[1]?.hasRef()).toBe(false);
    expect((await later).ok).toBe(true);
  });

  it('a persisted bundle’s back-off is held while another bundle exists only in memory (one process, one hold)', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    put.mockResolvedValue({ ok: false, status: 503, retryable: true });
    const pipeline = pipelineWith(put, 80);
    const durable = pipeline.enqueue(bundle, persisted);
    await until(() => timers(80).length > 0);
    expect(timers(80)[0]?.hasRef()).toBe(false);
    const memoryOnly = pipeline.enqueue(bundle);
    await until(() => timers(80).length > 1);
    expect(timers(80)[0]?.hasRef()).toBe(true); // the pending one is held from then on
    put.mockResolvedValue({ ok: true });
    expect((await memoryOnly).ok).toBe(true);
    expect((await durable).ok).toBe(true);
  });

  it('a bundle whose durable write is still running is held until the write lands (true), then let go', async () => {
    const timers = trackTimers();
    let land: (ok: boolean) => void = () => {};
    const writing = new Promise<boolean>((resolve) => {
      land = resolve;
    });
    const pipeline = pipelineWith(failingThenOk(1), 300);
    const result = pipeline.enqueue(bundle, { persisted: writing });
    await until(() => timers(300).length > 0);
    const backoff = timers(300)[0] as Handle;
    expect(backoff.hasRef()).toBe(true);
    land(true);
    await until(() => !backoff.hasRef());
    expect(backoff.hasRef()).toBe(false);
    expect((await result).ok).toBe(true);
  });

  for (const [label, outcome] of [
    ['answers false', (resolve: (ok: boolean) => void) => resolve(false)],
    ['rejects', (_: unknown, reject: (e: unknown) => void) => reject(new Error('disk'))],
  ] as const) {
    it(`a bundle whose durable write ${label} stays held until it settles`, async () => {
      const timers = trackTimers();
      let settle: () => void = () => {};
      const writing = new Promise<boolean>((resolve, reject) => {
        settle = () => (outcome as (a: typeof resolve, b: typeof reject) => void)(resolve, reject);
      });
      const pipeline = pipelineWith(failingThenOk(2), 40);
      const result = pipeline.enqueue(bundle, { persisted: writing });
      await until(() => timers(40).length > 0);
      settle();
      await until(() => timers(40).length > 1);
      expect(timers(40)[0]?.hasRef()).toBe(true);
      expect(timers(40)[1]?.hasRef()).toBe(true);
      expect((await result).ok).toBe(true);
    });
  }

  it('a bundle that waited for a slot carries its durable state to the attempt (memory-only ⇒ held)', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    let open: () => void = () => {};
    put.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          open = () => resolve({ ok: true });
        }),
    );
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValue({ ok: true });
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => 35,
      bufferSize: 1,
    });
    const pipeline = createUploadPipeline(rest);
    const first = pipeline.enqueue(bundle, persisted);
    const waiting = pipeline.enqueue(bundle); // no slot: waits, then runs memory-only
    await until(() => put.mock.calls.length > 0);
    open();
    await until(() => timers(35).length > 0);
    expect(timers(35)[0]?.hasRef()).toBe(true);
    expect((await first).ok).toBe(true);
    expect((await waiting).ok).toBe(true);
  });

  it('a memory-only bundle WAITING for a slot holds the process: the persisted upload ahead of it is not let go', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValue({ ok: true });
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => 37,
      bufferSize: 1,
    });
    const pipeline = createUploadPipeline(rest);
    const first = pipeline.enqueue(bundle, persisted); // on disk: its own back-off would be let go
    const waiting = pipeline.enqueue(bundle); // memory-only, never attempted yet: only this process has it
    await until(() => timers(37).length > 0);
    expect(timers(37)[0]?.hasRef()).toBe(true);
    expect((await first).ok).toBe(true);
    expect((await waiting).ok).toBe(true);
  });

  it('a waiter settled by suspend() leaves no hold behind', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValue({ ok: true });
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => 38,
      bufferSize: 1,
    });
    const pipeline = createUploadPipeline(rest);
    const first = pipeline.enqueue(bundle, persisted);
    const waiting = pipeline.enqueue(bundle);
    await until(() => timers(38).length > 0);
    pipeline.suspend?.(); // the waiter settles now, and its hold goes with it
    expect((await waiting).ok).toBe(false);
    expect((await first).ok).toBe(false); // ended at its retry point by the suspension
    pipeline.resume?.();
    const again = pipeline.enqueue(bundle, persisted);
    await until(() => timers(38).length > 1);
    expect(timers(38)[1]?.hasRef()).toBe(false); // nothing left holding
    expect((await again).ok).toBe(true);
  });

  it('a persisted bundle that waited for a slot stays unheld', async () => {
    const timers = trackTimers();
    const put = vi.fn<BundleUploader['putBundle']>();
    let open: () => void = () => {};
    put.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          open = () => resolve({ ok: true });
        }),
    );
    put.mockResolvedValueOnce({ ok: false, status: 503, retryable: true });
    put.mockResolvedValue({ ok: true });
    const { sleep: _omit, ...rest } = deps({
      uploader: fakeUploader(put),
      computeDelay: () => 36,
      bufferSize: 1,
    });
    const pipeline = createUploadPipeline(rest);
    const first = pipeline.enqueue(bundle, persisted);
    const waiting = pipeline.enqueue(bundle, persisted);
    await until(() => put.mock.calls.length > 0);
    open();
    await until(() => timers(36).length > 0);
    expect(timers(36)[0]?.hasRef()).toBe(false);
    expect((await first).ok).toBe(true);
    expect((await waiting).ok).toBe(true);
  });

  it('a runtime whose timers cannot be ref’d / unref’d (a browser number handle) still retries', async () => {
    vi.spyOn(timerHost, 'setTimeout').mockImplementation((cb: () => void, ms?: number) => {
      realSetTimeout(cb, ms);
      return 7;
    });
    const pipeline = pipelineWith(failingThenOk(1), 30);
    const result = pipeline.enqueue(bundle);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5)); // the back-off is waiting
    const release = pipeline.hold?.() as () => void; // (un)ref of a number: no-ops, never a throw
    expect(await pipeline.flush()).toBe(true);
    release();
    expect((await result).ok).toBe(true);
  });
});

describe('createUploadPipeline — failure outcomes', () => {
  it('reports a drop outcome with reason "upload_failed" on failure', async () => {
    const outcomes: PipelineOutcome[] = [];
    const put = vi.fn(async () => ({ ok: false, status: 400, retryable: false }) as PutResult);
    await createUploadPipeline(
      deps({ uploader: fakeUploader(put), onOutcome: (o) => outcomes.push(o) }),
    ).enqueue(bundle);
    expect(outcomes).toEqual([{ kind: 'drop', category: 'issue', reason: 'upload_failed' }]);
  });
});

describe('createUploadPipeline — operation rejections (enqueue never rejects)', () => {
  it('resolves to a failed result and records a drop when putBundle rejects', async () => {
    const outcomes: PipelineOutcome[] = [];
    const put = vi.fn<BundleUploader['putBundle']>(async () => {
      throw new Error('socket hang up');
    });
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put), onOutcome: (o) => outcomes.push(o) }),
    ).enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(outcomes).toContainEqual({ kind: 'drop', category: 'issue', reason: 'upload_failed' });
  });

  it('preserves a BugseeError thrown by putBundle', async () => {
    const boom = new BugseeError('put threw', 0);
    const put = vi.fn<BundleUploader['putBundle']>(async () => {
      throw boom;
    });
    const result = await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue(
      bundle,
    );
    expect(result.error).toBe(boom);
  });

  it('uploads without a checksum, recording success, when an injected sha256 rejects', async () => {
    const outcomes: PipelineOutcome[] = [];
    const put = vi.fn<BundleUploader['putBundle']>(async () => ({ ok: true }));
    const result = await createUploadPipeline(
      deps({
        uploader: fakeUploader(put),
        sha256: async () => {
          throw new BugseeError('checksum boom', 0);
        },
        onOutcome: (o) => outcomes.push(o),
      }),
    ).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect(put.mock.calls[0]?.[2]).not.toHaveProperty('checksumSha256');
    expect(outcomes).toEqual([{ kind: 'success', category: 'issue' }]);
  });

  it('uploads without a checksum when an injected sha256 throws synchronously', async () => {
    const put = vi.fn<BundleUploader['putBundle']>(async () => ({ ok: true }));
    const result = await createUploadPipeline(
      deps({
        uploader: fakeUploader(put),
        sha256: () => {
          throw new Error('sync boom');
        },
      }),
    ).enqueue(bundle);
    expect(result.ok).toBe(true);
    expect(put.mock.calls[0]?.[2]).not.toHaveProperty('checksumSha256');
  });
});

describe('createUploadPipeline — backpressure & buffer', () => {
  it('makes a bundle WAIT for a slot rather than refusing it', async () => {
    // `bufferSize` is a CONCURRENCY limit, not an admission limit. Refusing the overflow meant a burst
    // of incidents past it was answered "queue overflow" and never retried in-process — a server
    // failing fifty requests at once uploaded a handful and left the rest for the next restart.
    const gate = createDeferred<PutResult>();
    const outcomes: PipelineOutcome[] = [];
    const pipeline = createUploadPipeline(
      deps({
        uploader: fakeUploader(() => gate.promise),
        bufferSize: 1,
        onOutcome: (o) => outcomes.push(o),
      }),
    );
    const first = pipeline.enqueue(bundle); // occupies the single slot (pending)
    const second = pipeline.enqueue(bundle); // waits for it, rather than being dropped
    await Promise.resolve();
    expect(outcomes).not.toContainEqual({
      kind: 'drop',
      category: 'issue',
      reason: 'queue_overflow',
    });
    gate.resolve({ ok: true });
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true); // uploaded once the slot freed
  });

  it('refuses only past the hard waiting cap, so memory stays bounded', async () => {
    const gate = createDeferred<PutResult>();
    const outcomes: PipelineOutcome[] = [];
    const pipeline = createUploadPipeline(
      deps({
        uploader: fakeUploader(() => gate.promise),
        bufferSize: 1,
        maxWaiting: 2,
        onOutcome: (o) => outcomes.push(o),
      }),
    );
    void pipeline.enqueue(bundle); // the slot
    void pipeline.enqueue(bundle); // waiting 1
    void pipeline.enqueue(bundle); // waiting 2
    const refused = await pipeline.enqueue(bundle); // past the cap
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe(QUEUE_OVERFLOW_CODE);
    expect(outcomes).toContainEqual({ kind: 'drop', category: 'issue', reason: 'queue_overflow' });
    gate.resolve({ ok: true });
  });

  it('uploads an entire burst as slots free, in order', async () => {
    const uploaded: string[] = [];
    const pipeline = createUploadPipeline(
      deps({
        uploader: {
          putBundle: async (_url, _body, o) => {
            uploaded.push(o.fileName);
            return { ok: true };
          },
        },
        bufferSize: 2,
      }),
    );
    const names = Array.from({ length: 25 }, (_, i) => `b${i}.bundle.zip`);
    const results = await Promise.all(
      names.map((n) => pipeline.enqueue({ ...bundle, fileName: n })),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(uploaded.sort()).toEqual(names.sort());
  });

  it('frees a slot once an operation settles', async () => {
    const put = vi.fn(async () => ({ ok: true }) as PutResult);
    const pipeline = createUploadPipeline(deps({ uploader: fakeUploader(put), bufferSize: 1 }));
    await pipeline.enqueue(bundle);
    const second = await pipeline.enqueue(bundle); // slot freed after the first settled
    expect(second.ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(2);
  });
});

describe('createUploadPipeline — drop & flush', () => {
  it('drop() reports a drop outcome with the given reason and category', () => {
    const outcomes: PipelineOutcome[] = [];
    createUploadPipeline(deps({ onOutcome: (o) => outcomes.push(o) })).drop('rate_limit', 'issue');
    expect(outcomes).toEqual([{ kind: 'drop', category: 'issue', reason: 'rate_limit' }]);
  });

  it('flush resolves true immediately when nothing is in flight', async () => {
    expect(await createUploadPipeline(deps({})).flush(1000)).toBe(true);
  });

  it('flush waits for in-flight operations to drain', async () => {
    const gate = createDeferred<PutResult>();
    const pipeline = createUploadPipeline(deps({ uploader: fakeUploader(() => gate.promise) }));
    const op = pipeline.enqueue(bundle);
    let flushed = false;
    const flushing = pipeline.flush().then((r) => {
      flushed = r;
    });
    expect(flushed).toBe(false);
    gate.resolve({ ok: true });
    await op;
    await flushing;
    expect(flushed).toBe(true);
  });

  it('flush returns false when in-flight work does not drain before the timeout', async () => {
    const gate = createDeferred<PutResult>();
    // flush's timeout uses the injected sleep (immediate here), so the timeout wins the race.
    const pipeline = createUploadPipeline(deps({ uploader: fakeUploader(() => gate.promise) }));
    pipeline.enqueue(bundle);
    expect(await pipeline.flush(10)).toBe(false);
    gate.resolve({ ok: true });
  });
});

describe('createUploadPipeline — diagnosability', () => {
  it("surfaces the transport's error as the failure's cause", async () => {
    // Without it, `onError` and `UploadResult.error` say only "bundle upload failed (status 0)" for
    // every network-level failure there is.
    const boom = new Error('ECONNRESET');
    const pipeline = createUploadPipeline(
      deps({
        uploader: fakeUploader(
          vi.fn(async () => ({ ok: false, status: 0, retryable: true, cause: boom }) as PutResult),
        ),
        maxRetries: 0,
      }),
    );
    const result = await pipeline.enqueue(bundle);
    expect(result.ok).toBe(false);
    expect(result.error?.cause).toBe(boom);
  });
});

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// INTEGRATION — the REAL BugseeApi over a fake transport, so the whole control-plane verdict path runs
// ══════════════════════════════════════════════════════════════════════════════════════════════════
//
// Every test above injects a `BugseeApi` double that throws a ready-made `BugseeError`, so the step that
// actually DECIDES the verdict — reading the collector's `error.code` off the wire — was never covered
// end to end. That is precisely where the gap lived: `bugsee-api.ts` threw on a non-2xx status before
// looking at the body, so a `14019 InvalidAppToken` delivered with an HTTP 400 reached this pipeline with
// no `serverCode`, was classified transient, and was re-uploaded at every launch for the life of the
// installation — while the byte-identical body on an HTTP 200 was classified permanent and freed.
describe('createUploadPipeline + createBugseeApi — the control plane end to end', () => {
  const enc = (json: unknown): Uint8Array => strToU8(JSON.stringify(json));
  const sessionOk = {
    status: 200,
    headers: {},
    body: enc({ ok: true, result: { access_token: 't' } }),
  };

  /**
   * Wire the REAL api to a transport that answers `on` with `status` + `body`, and count the calls.
   * The signed PUT always succeeds, so anything that fails here failed on the control plane.
   */
  const wired = (on: '/v2/sessions' | '/v2/issues', status: number, body: unknown) => {
    const calls = { session: 0, issue: 0 };
    const transport = async (url: string) => {
      const which = url.endsWith('/v2/sessions') ? 'session' : 'issue';
      calls[which] += 1;
      if (url.endsWith(on)) {
        return { status, headers: {}, body: enc(body) };
      }
      return which === 'session'
        ? sessionOk
        : {
            status: 200,
            headers: {},
            body: enc({
              ok: true,
              result: { endpoint: 'https://put/1', issue_id: 'i1', recording_id: 'r1' },
            }),
          };
    };
    const api = createBugseeApi(transport, {
      baseUrl: 'https://api.test',
      appToken: 'tok',
      sdkVersion: '0',
    });
    return { api, calls };
  };
  const envelope = (code: number, type: string) => ({
    ok: false,
    error: { type, message: type, code },
  });
  const run = (api: BugseeApi) =>
    createUploadPipeline(deps({ api, maxRetries: 2 })).enqueue(bundle);

  it.each([
    ['/v2/issues' as const, 400],
    ['/v2/issues' as const, 404],
    ['/v2/sessions' as const, 400],
    ['/v2/sessions' as const, 403],
  ])('drops the bundle on a permanent collector code carried by a %s HTTP %i', async (on, status) => {
    const { api, calls } = wired(on, status, envelope(14019, 'InvalidAppTokenError'));
    const result = await run(api);
    expect(result.permanent).toBe(true); // the durable queue frees it — no more launch-forever loop
    expect(result.error?.serverCode).toBe(14019);
    expect(result.error?.code).toBe(status); // the status is still reported, just not as the verdict
    expect(result.error?.fatal).toBe(false); // a bad token drops a payload; it does not stop the SDK
    expect(calls[on === '/v2/sessions' ? 'session' : 'issue']).toBe(1); // not retried
  });

  it('switches the SDK off when KILL_SDK (99099) arrives WITH a status, not only inside a 200', async () => {
    const { api } = wired('/v2/sessions', 400, envelope(99099, 'KillSdkError'));
    const result = await run(api);
    expect(result.error?.fatal).toBe(true);
    expect(result.permanent).toBe(true);
  });

  it.each([
    [503, 99013, 'ServerTooBusy — the collector is shedding load, not refusing the payload'],
    [400, 14002, 'SessionNotFound — the session is stale, the payload is fine'],
    [400, 123_456, 'a code this SDK has never heard of'],
  ])('KEEPS the bundle for a %i carrying %i (%s)', async (status, code) => {
    const { api, calls } = wired('/v2/sessions', status, envelope(code, 'X'));
    const result = await run(api);
    expect(result.permanent).toBeUndefined();
    expect(calls.session).toBe(3); // initial + 2 retries, then kept for the next launch
  });

  // ── THE DECISION, pinned. ────────────────────────────────────────────────────────────────────────
  //
  // Android's issue-create path DOES fall back to the HTTP status when the body carries no code, and
  // `classifyHttpStatus` calls any non-401/408/425/429 4xx PERMANENT — which would delete the report.
  // This SDK deliberately does NOT follow it there, and this test is the fence:
  //
  //   • Android's OWN session path disagrees with its issue path about the identical status: an
  //     `/v2/sessions` non-2xx with no body code becomes `UNKNOWN_ERROR` → `classifyServerErrorCode(0)`
  //     → TRANSIENT → retry (`CommunicationRequests.obtainSession`). Two adjacent calls to the same
  //     collector cannot both be right, which is the tell that the STATUS is not the verdict — the
  //     collector's code is.
  //   • A bare 4xx on the control plane is the answer an intermediary gives: a captive portal, a
  //     corporate MITM proxy, a WAF, a stale CDN route, a service worker. None of them read the payload.
  //   • Widening a deletion path on a status is what produced a NEW data-loss path in each of three
  //     consecutive rounds of review here (`status >= 500` deleted every 401/408/425/429).
  //
  // The cost of NOT classifying was "retried forever". That cost is now paid for separately, by BOUNDS
  // rather than by verdicts: node sweeps dead subtrees at 7 days, the durable queue's own retention caps
  // at 32 bundles / 64 MiB / 7 days, and `recoverSiblingBundleQueue` now applies that same age bound on
  // browser and worker, which is where "forever" was literally true.
  it.each([
    ['/v2/issues' as const, 400],
    ['/v2/issues' as const, 403],
    ['/v2/issues' as const, 404],
    ['/v2/issues' as const, 422],
    ['/v2/sessions' as const, 400],
    ['/v2/sessions' as const, 404],
  ])('KEEPS the bundle for a NAKED %s HTTP %i — a status is never a verdict here', async (on, status) => {
    const { api } = wired(on, status, { message: 'Bad Request' });
    const result = await run(api);
    expect(result.permanent).toBeUndefined();
    expect(result.error?.fatal).toBe(false);
    expect(result.error?.serverCode).toBeUndefined();
  });
});

describe('createUploadPipeline — body ownership', () => {
  const disposable = (over: { dispose?: () => void | Promise<void> } = {}) => {
    const dispose = vi.fn(over.dispose ?? (() => {}));
    return { body: { ...createMemoryBody([new Uint8Array([1, 2, 3])]), dispose }, dispose };
  };

  it('disposes the body after a successful upload', async () => {
    const { body, dispose } = disposable();
    await createUploadPipeline(deps({})).enqueue({ ...bundle, body });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes the body after a failed upload too (the durable copy, if any, is separate)', async () => {
    const put = vi.fn(async () => ({ ok: false, status: 400, retryable: false }) as PutResult);
    const { body, dispose } = disposable();
    const result = await createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue({
      ...bundle,
      body,
    });
    expect(result.ok).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes the body of a refused (queue overflow) upload', async () => {
    const put = vi.fn(async () => new Promise<PutResult>(() => {}));
    const pipeline = createUploadPipeline(
      deps({ uploader: fakeUploader(put), bufferSize: 1, maxWaiting: 0 }),
    );
    void pipeline.enqueue(bundle);
    const { body, dispose } = disposable();
    await pipeline.enqueue({ ...bundle, body });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('does not dispose while the upload is still running', async () => {
    let release: (value: PutResult) => void = () => {};
    const put = vi.fn(() => new Promise<PutResult>((resolve) => (release = resolve)));
    const { body, dispose } = disposable();
    const pending = createUploadPipeline(deps({ uploader: fakeUploader(put) })).enqueue({
      ...bundle,
      body,
    });
    await vi.waitFor(() => expect(put).toHaveBeenCalled());
    expect(dispose).not.toHaveBeenCalled();
    release({ ok: true });
    await pending;
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('a dispose that throws or rejects never changes the upload result and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const proc = (
      globalThis as unknown as {
        process: {
          on: (e: string, f: (r: unknown) => void) => void;
          off: (e: string, f: (r: unknown) => void) => void;
        };
      }
    ).process;
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    proc.on('unhandledRejection', listener);
    try {
      for (const dispose of [
        () => {
          throw new Error('sync');
        },
        () => Promise.reject(new Error('async')),
      ]) {
        // A plain function, not vi.fn: a mock attaches its own handler to a returned promise and would hide the leak.
        const body = { ...createMemoryBody([new Uint8Array([1, 2, 3])]), dispose };
        const result = await createUploadPipeline(deps({})).enqueue({ ...bundle, body });
        expect(result.ok).toBe(true);
      }
      // unhandledRejection is raised after a macrotask turn, so wait for one
      const timer = (
        globalThis as unknown as { setTimeout: (f: () => void, ms: number) => unknown }
      ).setTimeout;
      await new Promise<void>((resolve) => timer(() => resolve(), 20));
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listener);
    }
  });

  it('keeps and re-reads the same body across a retry and a renew, and disposes it once, after the last PUT', async () => {
    const events: string[] = [];
    const { body, dispose } = disposable({ dispose: () => void events.push('dispose') });
    const sent: unknown[] = [];
    const results: PutResult[] = [
      { ok: false, status: 500, retryable: true },
      { ok: false, status: 403, retryable: false },
      { ok: true },
    ];
    const put = vi.fn(async (_url: string, b: unknown) => {
      sent.push(b);
      events.push('put');
      return results.shift() as PutResult;
    });
    const result = await createUploadPipeline(
      deps({ uploader: fakeUploader(put as never) }),
    ).enqueue({
      ...bundle,
      body,
    });
    expect(result.ok).toBe(true);
    expect(sent).toHaveLength(3);
    expect(sent.every((b) => b === body)).toBe(true);
    expect(events).toEqual(['put', 'put', 'put', 'dispose']);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('checks the body is readable once (before the issue), not per attempt', async () => {
    const readyCalls: number[] = [];
    const base = createMemoryBody([new Uint8Array([1, 2, 3])]);
    const body = { ...base, ready: async () => void readyCalls.push(1) };
    const results: PutResult[] = [{ ok: false, status: 500, retryable: true }, { ok: true }];
    const put = vi.fn(async () => results.shift() as PutResult);
    const api = fakeApi();
    await createUploadPipeline(deps({ api, uploader: fakeUploader(put) })).enqueue({
      ...bundle,
      body,
    });
    expect(readyCalls).toHaveLength(1);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('raw bytes need no disposal (nothing to call)', async () => {
    const result = await createUploadPipeline(deps({})).enqueue(bundle);
    expect(result.ok).toBe(true);
  });
});

/**
 * A timer seam that records every pending timer, so a test can see exactly what would still hold a process's
 * event loop open — the measured bug: stop() returned, and the retry back-off timers kept a node process alive
 * for ~67 s afterwards.
 */
function fakeTimers() {
  let nextHandle = 1;
  const live = new Map<number, { callback: () => void; ms: number }>();
  return {
    live,
    setTimeout: vi.fn((callback: () => void, ms: number): unknown => {
      const handle = nextHandle;
      nextHandle += 1;
      live.set(handle, { callback, ms });
      return handle;
    }),
    clearTimeout: vi.fn((handle: unknown): void => {
      live.delete(handle as number);
    }),
    /** Fire every pending timer (as if its delay elapsed). */
    elapse(): void {
      for (const [handle, timer] of [...live]) {
        live.delete(handle);
        timer.callback();
      }
    },
  };
}
const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !condition(); i += 1) {
    await Promise.resolve();
  }
  expect(condition()).toBe(true);
};

describe('createUploadPipeline — suspend (stop must not leave retry timers behind)', () => {
  // Defaults the suspend tests share: the REAL default sleep over a recording timer seam, a 10 s back-off.
  const suspendDeps = (over: Partial<UploadPipelineOptions>): UploadPipelineOptions => {
    const { sleep: _real, ...rest } = deps({ computeDelay: () => 10_000, ...over });
    return rest;
  };

  it('cancels a pending session/issue back-off timer and ends that operation as retryable', async () => {
    const timers = fakeTimers();
    const ensureSession = vi.fn(async (): Promise<AccessToken> => {
      throw new Error('ECONNREFUSED');
    });
    const outcomes: PipelineOutcome[] = [];
    const pipeline = createUploadPipeline(
      suspendDeps({ api: fakeApi({ ensureSession }), timers, onOutcome: (o) => outcomes.push(o) }),
    );
    const result = pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);
    expect([...timers.live.values()][0]?.ms).toBe(10_000);

    pipeline.suspend?.();

    expect(timers.live.size).toBe(0); // the timer itself is cleared, not merely ignored
    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(settled.permanent).toBeUndefined(); // the durable queue keeps it for the next launch
    expect(settled.error?.message).toBe('session/issue failed');
    expect((settled.error?.cause as Error).message).toBe('ECONNREFUSED'); // the real failure is kept
    expect(ensureSession).toHaveBeenCalledTimes(1); // and it was NOT retried
    expect(outcomes).toEqual([{ kind: 'drop', category: 'issue', reason: 'upload_failed' }]);
    expect(timers.live.size).toBe(0);
  });

  it('cancels a pending PUT back-off timer: no further PUT, the status is kept', async () => {
    const timers = fakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    const result = pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);

    pipeline.suspend?.();

    const settled = await result;
    expect(timers.live.size).toBe(0);
    expect(settled.ok).toBe(false);
    expect(settled.permanent).toBeUndefined();
    expect(settled.error?.code).toBe(503);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('an attempt already on the wire when suspend() is called is not retried once it fails', async () => {
    const timers = fakeTimers();
    const gate = createDeferred<PutResult>();
    const put = vi.fn(() => gate.promise);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    const result = pipeline.enqueue(bundle);
    await until(() => put.mock.calls.length === 1);

    pipeline.suspend?.();
    gate.resolve({ ok: false, status: 502, retryable: true });

    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(settled.error?.code).toBe(502);
    expect(put).toHaveBeenCalledTimes(1);
    expect(timers.setTimeout).not.toHaveBeenCalled(); // no back-off was ever scheduled
  });

  it('a session failure on the wire when suspend() is called is not retried either', async () => {
    const timers = fakeTimers();
    const gate = createDeferred<AccessToken>();
    const ensureSession = vi.fn(() => gate.promise);
    const pipeline = createUploadPipeline(suspendDeps({ api: fakeApi({ ensureSession }), timers }));
    const result = pipeline.enqueue(bundle);
    await until(() => ensureSession.mock.calls.length === 1);

    pipeline.suspend?.();
    gate.reject(new BugseeError('offline', 0));

    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(settled.error?.message).toBe('offline');
    expect(ensureSession).toHaveBeenCalledTimes(1);
    expect(timers.setTimeout).not.toHaveBeenCalled();
  });

  it('a 403 that lands after suspend() does not renew the signed url (no request whose result nobody uses)', async () => {
    const gate = createDeferred<PutResult>();
    const put = vi.fn(() => gate.promise);
    const api = fakeApi();
    const pipeline = createUploadPipeline(suspendDeps({ api, uploader: fakeUploader(put) }));
    const result = pipeline.enqueue(bundle);
    await until(() => put.mock.calls.length === 1);
    pipeline.suspend?.();
    gate.resolve({ ok: false, status: 403, retryable: false });
    const settled = await result;
    expect(api.renewUpload).not.toHaveBeenCalled();
    expect(settled.ok).toBe(false);
    expect(settled.permanent).toBeUndefined(); // retryable: the durable queue keeps it
    expect(settled.error?.code).toBe(403);
  });

  it('a throwing onOutcome cannot stop suspend() settling every waiting bundle and waking every back-off', async () => {
    const timers = fakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    let throwing = false; // only while suspend() settles the waiters
    const pipeline = createUploadPipeline(
      suspendDeps({
        uploader: fakeUploader(put),
        timers,
        bufferSize: 1,
        onOutcome: () => {
          if (throwing) throw new Error('sink failed');
        },
      }),
    );
    const first = pipeline.enqueue(bundle);
    const w1 = pipeline.enqueue(bundle);
    const w2 = pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);
    throwing = true;
    expect(() => pipeline.suspend?.()).not.toThrow();
    throwing = false;
    expect(timers.live.size).toBe(0);
    const [b, c] = await Promise.all([w1, w2]);
    expect(b.ok).toBe(false);
    expect(c.ok).toBe(false);
    await first;
  });

  it('an attempt that SUCCEEDS after suspend() still counts as delivered', async () => {
    const gate = createDeferred<PutResult>();
    const put = vi.fn(() => gate.promise);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put) }));
    const result = pipeline.enqueue(bundle);
    await until(() => put.mock.calls.length === 1);
    pipeline.suspend?.();
    gate.resolve({ ok: true });
    expect((await result).ok).toBe(true);
  });

  it('settles every bundle WAITING for a slot without ever starting it, and releases its body', async () => {
    const timers = fakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const outcomes: PipelineOutcome[] = [];
    const pipeline = createUploadPipeline(
      suspendDeps({
        uploader: fakeUploader(put),
        timers,
        bufferSize: 1,
        onOutcome: (o) => outcomes.push(o),
      }),
    );
    const dispose = vi.fn();
    const first = pipeline.enqueue(bundle);
    const waiting = pipeline.enqueue(
      { ...bundle, body: { ...createMemoryBody([new Uint8Array([7])]), dispose } },
      { category: 'performance' },
    );
    await until(() => timers.live.size === 1);

    pipeline.suspend?.();

    const [a, b] = await Promise.all([first, waiting]);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
    expect(b.permanent).toBeUndefined();
    expect(b.error?.message).toMatch(/suspended/);
    expect(put).toHaveBeenCalledTimes(1); // the waiting bundle never reached the wire
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(outcomes).toContainEqual({
      kind: 'drop',
      category: 'performance',
      reason: 'upload_failed',
    });
    expect(timers.live.size).toBe(0);
  });

  it('lets an unbounded flush() finish once the retry loops are suspended', async () => {
    const timers = fakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    void pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);
    const flushed = pipeline.flush();
    pipeline.suspend?.();
    expect(await flushed).toBe(true);
  });

  it('while suspended a newly enqueued bundle gets ONE attempt and no back-off (a report that finished assembling late)', async () => {
    const timers = fakeTimers();
    const ensureSession = vi.fn(async (): Promise<AccessToken> => {
      throw new BugseeError('offline', 0);
    });
    const pipeline = createUploadPipeline(suspendDeps({ api: fakeApi({ ensureSession }), timers }));
    pipeline.suspend?.();
    const settled = await pipeline.enqueue(bundle);
    expect(settled.ok).toBe(false);
    expect(settled.permanent).toBeUndefined();
    expect(ensureSession).toHaveBeenCalledTimes(1);
    expect(timers.setTimeout).not.toHaveBeenCalled();
  });

  it('while suspended a newly enqueued PUT that fails is not retried either', async () => {
    const timers = fakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    pipeline.suspend?.();
    const settled = await pipeline.enqueue(bundle);
    expect(settled.error?.code).toBe(503);
    expect(put).toHaveBeenCalledTimes(1);
    expect(timers.setTimeout).not.toHaveBeenCalled();
  });

  it('resume() restores retrying: a bundle enqueued afterwards backs off and retries as normal', async () => {
    const timers = fakeTimers();
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    pipeline.suspend?.(); // nothing pending: nothing to settle
    pipeline.resume?.();
    const result = pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);
    timers.elapse();
    expect((await result).ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('a back-off that elapses on its own leaves nothing for suspend() to clear', async () => {
    const timers = fakeTimers();
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put), timers }));
    const result = pipeline.enqueue(bundle);
    await until(() => timers.live.size === 1);
    timers.elapse();
    expect((await result).ok).toBe(true);
    const clearsBefore = timers.clearTimeout.mock.calls.length;
    pipeline.suspend?.();
    expect(timers.clearTimeout.mock.calls.length).toBe(clearsBefore); // nothing was left to cancel
  });

  it('an injected sleep that REJECTS ends its back-off instead of hanging the operation', async () => {
    const put = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValueOnce({ ok: true });
    const sleep = vi.fn(async (_ms: number): Promise<void> => {
      throw new Error('timer gone');
    });
    const result = await createUploadPipeline(deps({ uploader: fakeUploader(put), sleep })).enqueue(
      bundle,
    );
    expect(result.ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('wakes an INJECTED sleep it cannot cancel, so the operation still ends', async () => {
    const never = vi.fn((_ms: number) => new Promise<void>(() => {}));
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const pipeline = createUploadPipeline(deps({ uploader: fakeUploader(put), sleep: never }));
    const result = pipeline.enqueue(bundle);
    await until(() => never.mock.calls.length === 1);
    pipeline.suspend?.();
    const settled = await result;
    expect(settled.ok).toBe(false);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("flush(timeout) clears its own deadline timer when the drain wins (it must not hold the process for the deadline's length)", async () => {
    const timers = fakeTimers();
    const gate = createDeferred<PutResult>();
    const pipeline = createUploadPipeline(
      suspendDeps({ uploader: fakeUploader(() => gate.promise), timers }),
    );
    void pipeline.enqueue(bundle);
    const flushed = pipeline.flush(30_000);
    expect([...timers.live.values()].map((t) => t.ms)).toEqual([30_000]);
    gate.resolve({ ok: true });
    expect(await flushed).toBe(true);
    expect(timers.live.size).toBe(0);
  });

  it('flush(timeout) still answers false when its deadline fires first', async () => {
    const timers = fakeTimers();
    const gate = createDeferred<PutResult>();
    const pipeline = createUploadPipeline(
      suspendDeps({ uploader: fakeUploader(() => gate.promise), timers }),
    );
    void pipeline.enqueue(bundle);
    const flushed = pipeline.flush(30_000);
    timers.elapse();
    expect(await flushed).toBe(false);
    gate.resolve({ ok: true });
  });

  it('uses the global timers by default', async () => {
    vi.useFakeTimers();
    const put = vi.fn(async () => ({ ok: false, status: 503, retryable: true }) as PutResult);
    const pipeline = createUploadPipeline(suspendDeps({ uploader: fakeUploader(put) }));
    const result = pipeline.enqueue(bundle);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    pipeline.suspend?.();
    expect(vi.getTimerCount()).toBe(0);
    expect((await result).ok).toBe(false);
  });
});

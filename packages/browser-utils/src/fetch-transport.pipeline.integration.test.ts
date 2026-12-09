import {
  type Bundle,
  createBugseeApi,
  createBundleUploader,
  createUploadPipeline,
  type PipelineOutcome,
} from '@bugsee/core';
import type { RequestJson } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createFetchTransport, type FetchLike } from './fetch-transport';

// Round 21, item 7: core's REAL upload pipeline (createBugseeApi + createBundleUploader + createUploadPipeline) over the REAL browser
// fetch transport. A page that has left sends nothing, and the pipeline must read that refusal as a RETRYABLE failure: it retries
// (each retry refused before `fetch`), and settles `ok: false` and NOT `permanent`, so the durable layer keeps the staged bundle and the
// next page recovers the incident. A permanent verdict would free the bundle (the incident lost); a request that went out anyway is the
// round 20 duplicate. The launch-level wiring (markers, staged bundle, the next page's recovery) is in
// packages/browser/src/launch.departed-page.test.ts.

const request: RequestJson = {
  type: 'error',
  summary: 's',
  severity: 3,
  source: { type: 'crash', mechanism: 'uncaught' },
  created_on: '2026-12-07T00:00:00Z',
  environment: {
    platform: { type: 'web', version: '1' },
    runtime: { type: 'web', version: '' },
    sdk: { version: '0.0.0', type: 'javascript' },
  },
};
const bundle = (): Bundle => ({
  request,
  body: new Uint8Array([1, 2, 3]),
  fileName: 'a.bundle.zip',
});
const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200 });

/** The collector: the whole upload path answered; `paths` is every request that reached `fetch`. */
function collector() {
  const paths: string[] = [];
  const fetchImpl = vi.fn<FetchLike>(async (url) => {
    paths.push(url.replace('https://api.test', ''));
    if (url.endsWith('/v2/sessions')) return json({ access_token: 'access' });
    if (url.endsWith('/v2/issues')) {
      return json({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' });
    }
    return new Response(new Uint8Array(), { status: 200 });
  });
  return { paths, fetchImpl };
}

/** The real pipeline over the real fetch transport; `sleeps` records each backoff (the retries), which resolve at once. */
function pipelineOver(fetchImpl: FetchLike, departed: () => boolean) {
  const transport = createFetchTransport(fetchImpl, { departed });
  const sleeps: number[] = [];
  const outcomes: PipelineOutcome[] = [];
  const pipeline = createUploadPipeline({
    api: createBugseeApi(transport, {
      baseUrl: 'https://api.test',
      appToken: 'tok',
      sdkVersion: '0',
      sendUserAgent: false,
    }),
    uploader: createBundleUploader(transport),
    sha256: async () => 'digest',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    computeDelay: (attempt) => attempt,
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  return { pipeline, sleeps, outcomes };
}

describe('the departed-page refusal through the real upload pipeline: a retryable failure', () => {
  it('a page that has not left uploads (the control: the same wiring delivers)', async () => {
    const server = collector();
    const { pipeline, sleeps } = pipelineOver(server.fetchImpl, () => false);
    expect((await pipeline.enqueue(bundle())).ok).toBe(true);
    expect(server.paths).toEqual(['/v2/sessions', '/v2/issues', 'https://s3.test/put']);
    expect(sleeps).toEqual([]);
  });

  it('a page that has left: every attempt is refused before fetch, retried with backoff, and the result is NOT permanent', async () => {
    const server = collector();
    const { pipeline, sleeps, outcomes } = pipelineOver(server.fetchImpl, () => true);
    const result = await pipeline.enqueue(bundle());
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('permanent'); // retryable: the durable layer keeps the bundle for the next page
    expect(result.error?.fatal).toBe(false); // nor does it switch the SDK off
    expect(String((result.error?.cause as Error | undefined)?.message)).toContain('has left');
    expect(sleeps).toEqual([1, 2, 3]); // retried, maxRetries (3) times: the pipeline read it as retryable
    expect(server.fetchImpl).not.toHaveBeenCalled(); // and nothing went out: no session, no issue, no bundle
    expect(outcomes).toEqual([{ kind: 'drop', category: 'issue', reason: 'upload_failed' }]);
  });

  it('the page leaves with its session request in flight: the cancellation, then retries refused, nothing more sent', async () => {
    let left = false;
    const server = collector();
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      if (fetchImpl.mock.calls.length === 1) {
        left = true; // the navigation: the next document is in place when the cancellation arrives
        throw new TypeError('Load failed');
      }
      return server.fetchImpl(url, init);
    });
    const { pipeline, sleeps } = pipelineOver(fetchImpl, () => left);
    const result = await pipeline.enqueue(bundle());
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('permanent');
    expect(sleeps).toEqual([1, 2, 3]);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // only the cancelled request
    expect(server.paths).toEqual([]);
  });

  it('the page leaves with its bundle PUT in flight: the PUT retries are refused, and the result is NOT permanent', async () => {
    let left = false;
    const server = collector();
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      if (url === 'https://s3.test/put') {
        left = true;
        throw new TypeError('Load failed');
      }
      return server.fetchImpl(url, init);
    });
    const { pipeline, sleeps } = pipelineOver(fetchImpl, () => left);
    const result = await pipeline.enqueue(bundle());
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('permanent');
    expect(sleeps).toEqual([1, 2, 3]); // the PUT phase's own retries, each refused
    expect(fetchImpl.mock.calls.map(([url]) => url.replace('https://api.test', ''))).toEqual([
      '/v2/sessions',
      '/v2/issues',
      'https://s3.test/put',
    ]);
  });
});

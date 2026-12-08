// Round 21, items 3 + 4: what an application wrote into its request context reached request.json unchecked. A trace id that is not a
// W3C id (upper case, the wrong length, all zeros) failed the collector's schema (`^[0-9a-f]{32}$`, never all zero), and a 5 M-character
// contextId made a 5 MB request.json. The REAL client assembles each report here, and the e2e-kit collector's own validator (the same
// upload-contract.schema.json the collector checks) judges it.
import { type Bundle, createClient, type RequestContext } from '@bugsee/core';
import { contractErrors } from '@bugsee/e2e-kit';
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

const environment: EnvironmentEnvelope = {
  platform: { type: 'linux', version: '1' },
  runtime: { type: 'node', version: '22' },
  sdk: { version: '0', type: 'javascript' },
} as EnvironmentEnvelope;

async function report(
  context: unknown,
): Promise<{ request: Record<string, unknown>; told: string[] }> {
  const bundles: Bundle[] = [];
  const told: string[] = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: Bundle) => {
        bundles.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () => environment,
    contextProvider: { getCurrent: () => context as RequestContext },
    onError: (error: unknown) => told.push((error as Error).message),
  });
  await client.logException(new Error('boom'));
  expect(bundles).toHaveLength(1);
  const files = unzipSync((bundles[0] as Bundle).body as Uint8Array);
  return { request: JSON.parse(strFromU8(files['request.json'] as Uint8Array)), told };
}

describe('request.json from an application-written request context satisfies the upload contract', () => {
  it('a W3C trace is sent as it is', async () => {
    const { request } = await report({ contextId: 'c1', trace: { traceId: TRACE, spanId: SPAN } });
    expect(contractErrors('requestJson', request)).toEqual([]);
    expect(request).toMatchObject({ context_id: 'c1', trace_id: TRACE, span_id: SPAN });
  });

  it('an upper-case W3C trace is the same trace, sent lower-cased', async () => {
    const { request, told } = await report({
      contextId: 'c1',
      trace: { traceId: TRACE.toUpperCase(), spanId: SPAN.toUpperCase() },
    });
    expect(contractErrors('requestJson', request)).toEqual([]);
    expect(request).toMatchObject({ trace_id: TRACE, span_id: SPAN });
    expect(told).toEqual([]);
  });

  it.each([
    ['ids of the wrong length', { traceId: 'ABC', spanId: 'def' }],
    ['all-zero ids', { traceId: '0'.repeat(32), spanId: '0'.repeat(16) }],
    ['non-hex ids', { traceId: 'z'.repeat(32), spanId: 'z'.repeat(16) }],
  ])('a trace of %s is left out (the context id still sent), told once', async (_label, trace) => {
    const { request, told } = await report({ contextId: 'c1', trace });
    expect(contractErrors('requestJson', request)).toEqual([]);
    expect(request.context_id).toBe('c1');
    expect(request).not.toHaveProperty('trace_id');
    expect(request).not.toHaveProperty('span_id');
    expect(told.filter((t) => t.includes('Request context trace is not a W3C trace'))).toHaveLength(
      1,
    );
  });

  it('a 5 M-character contextId is left out, told once; request.json stays small and valid', async () => {
    const { request, told } = await report({ contextId: 'c'.repeat(5_000_000) });
    expect(contractErrors('requestJson', request)).toEqual([]);
    expect(request).not.toHaveProperty('context_id');
    expect(JSON.stringify(request).length).toBeLessThan(10_000);
    expect(
      told.filter((t) => t.includes('Request context contextId is longer than 1024 characters')),
    ).toHaveLength(1);
  });
});

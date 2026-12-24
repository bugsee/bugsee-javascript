import { describe, expect, it, vi } from 'vitest';
import {
  type BundleAssemblyContext,
  buildRequestJson,
  MAX_DESCRIPTION_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TEXT_FIELD_LENGTH,
  readableRequest,
  TRUNCATED,
} from './bundle-assembler';
import { createReportingRequest, type ReportingRequest } from './reporting';

// Round 20: request.json carried the report's free text unbounded: an Error with a 50 MB message made a 100 MB request.json (its
// summary AND its description). Every free-text field is bounded HERE, in assembly, so every path (live, a recovered marker, a forwarded
// report) is: cut on a code point, with a visible marker, silently (the marker is the notice; a long error message is not a fault).

const context = (over: Partial<BundleAssemblyContext> = {}): BundleAssemblyContext =>
  ({
    appToken: 't',
    environment: {},
    attributes: {},
    clock: { wallNow: () => 0, monotonicNow: () => 0 },
    ...over,
  }) as BundleAssemblyContext;

const built = (fields: Record<string, unknown>, over: Partial<BundleAssemblyContext> = {}) => {
  const onError = vi.fn();
  const request = createReportingRequest({ source: { type: 'error' } });
  Object.assign(request.report, fields);
  const json = buildRequestJson(
    readableRequest(request) as ReportingRequest,
    context({ onError, ...over }),
    0,
  );
  return {
    json: json as unknown as Record<string, unknown>,
    told: onError.mock.calls.map(([e]) => (e as Error).message),
  };
};

describe('request.json free text is bounded (round 20)', () => {
  it('the bounds: a summary of 1,024 characters, a description of 64 Ki, every other text field 1,024', () => {
    expect([MAX_SUMMARY_LENGTH, MAX_DESCRIPTION_LENGTH, MAX_TEXT_FIELD_LENGTH]).toEqual([
      1024, 65536, 1024,
    ]);
    expect(TRUNCATED).toBe('… [truncated]');
  });

  it('a summary of exactly the bound is sent whole; one character more is cut to the bound, ending in the marker, untold', () => {
    const exact = 's'.repeat(MAX_SUMMARY_LENGTH);
    expect(built({ summary: exact }).json.summary).toBe(exact);
    const { json, told } = built({ summary: `${exact}!` });
    expect(json.summary).toBe(`${'s'.repeat(MAX_SUMMARY_LENGTH - TRUNCATED.length)}${TRUNCATED}`);
    expect(told).toEqual([]);
  });

  it('a 50 MB summary and description cost a bounded request.json', () => {
    const huge = 'E'.repeat(50 * 1024 * 1024);
    const { json } = built({ summary: huge, description: huge });
    expect((json.summary as string).length).toBe(MAX_SUMMARY_LENGTH);
    expect((json.description as string).length).toBe(MAX_DESCRIPTION_LENGTH);
    expect((json.description as string).endsWith(TRUNCATED)).toBe(true);
    expect(JSON.stringify(json).length).toBeLessThan(MAX_DESCRIPTION_LENGTH + 4 * 1024);
  });

  it('a description of exactly the bound is sent whole (scrubbed); one more character is cut', () => {
    const exact = 'd'.repeat(MAX_DESCRIPTION_LENGTH);
    expect(built({ description: exact }).json.description).toBe(exact);
    expect(built({ description: `${exact}d` }).json.description).toBe(
      `${'d'.repeat(MAX_DESCRIPTION_LENGTH - TRUNCATED.length)}${TRUNCATED}`,
    );
  });

  it('a cut description is still scrubbed: a token in the line that was cut never reaches the wire', () => {
    const line = '    at f (https://app.example/a.js?token=SECRETSECRET:1:2)';
    const pad = 'x'.repeat(MAX_DESCRIPTION_LENGTH - TRUNCATED.length - 30);
    const description = `${pad}\n${line}\n${'y'.repeat(MAX_DESCRIPTION_LENGTH)}`;
    const sent = built({ description }).json.description as string;
    expect(sent.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
    expect(sent.endsWith(TRUNCATED)).toBe(true);
    expect(sent).not.toContain('SECRET');
  });

  it('a description the scrubber LENGTHENS past the bound (a redacted value is longer than the value) is still bounded', () => {
    const line = '    at f (https://app.example/a.js?token=a:1:2)';
    const scrubbedLine = '    at f (https://app.example/a.js?token=%3Credacted%3E:1:2)';
    const room = MAX_DESCRIPTION_LENGTH - TRUNCATED.length;
    // Within the bound before scrubbing, over it after: cut, with the marker.
    const within = `${'w'.repeat(MAX_DESCRIPTION_LENGTH - line.length - 1)}\n${line}`;
    const sentWithin = built({ description: within }).json.description as string;
    expect(sentWithin).toBe(
      `${`${'w'.repeat(MAX_DESCRIPTION_LENGTH - line.length - 1)}\n${scrubbedLine}`.slice(0, room)}${TRUNCATED}`,
    );
    // Over the bound, and the scrubbed text (scrubbed BEFORE the cut, #688) is cut to the room left for the marker.
    const over = `${'o'.repeat(room - line.length - 1)}\n${line}\n${'o'.repeat(100)}`;
    const sentOver = built({ description: over }).json.description as string;
    expect(sentOver.length).toBe(MAX_DESCRIPTION_LENGTH);
    expect(sentOver).toBe(
      `${`${'o'.repeat(room - line.length - 1)}\n${scrubbedLine}\n${'o'.repeat(100)}`.slice(0, room)}${TRUNCATED}`,
    );
  });

  it('the cut never splits a surrogate pair', () => {
    const room = MAX_SUMMARY_LENGTH - TRUNCATED.length;
    // The pair straddles the cut (its high half is the last unit kept): both halves go.
    const summary = `${'a'.repeat(room - 1)}😀${'b'.repeat(TRUNCATED.length)}`;
    const sent = built({ summary }).json.summary as string;
    expect(sent).toBe(`${'a'.repeat(room - 1)}${TRUNCATED}`);
  });

  it("the email (the report's own, the request user, the global user), the origin, each label and each signature are bounded", () => {
    const long = 'z'.repeat(MAX_TEXT_FIELD_LENGTH + 1);
    const cut = `${'z'.repeat(MAX_TEXT_FIELD_LENGTH - TRUNCATED.length)}${TRUNCATED}`;
    const request = createReportingRequest({ source: { type: 'error' } });
    Object.assign(request.report, { email: long, labels: ['ok', long], signatures: [long] });
    (request.source as { origin?: string }).origin = long;
    const json = buildRequestJson(
      readableRequest(request) as ReportingRequest,
      context(),
      0,
    ) as unknown as Record<string, unknown>;
    expect(json.email).toBe(cut);
    expect(json.labels).toEqual(['ok', cut]);
    expect(json.signatures).toEqual([cut]);
    expect((json.source as { origin: string }).origin).toBe(cut);
    expect(built({}, { userIdentifier: long }).json.email).toBe(cut);
    expect(built({}, { requestContext: { contextId: 'c', user: long } as never }).json.email).toBe(
      cut,
    );
    const exact = 'z'.repeat(MAX_TEXT_FIELD_LENGTH);
    expect(built({ email: exact, labels: [exact], signatures: [exact] }).json).toMatchObject({
      email: exact,
      labels: [exact],
      signatures: [exact],
    });
  });
});

import { describe, expect, it } from 'vitest';
import { createReportingRequest, settleLists } from './reporting';

// Round 17: `settleLists`, the ONE read of every list a handler left (before any check), and the entry snapshot of the application's own
// lists (`createReportingRequest`).

const revoked = (): unknown[] => {
  const revocable = Proxy.revocable([] as unknown[], {});
  revocable.revoke();
  return revocable.proxy;
};

const long = (): unknown[] => new Array(1_001);

function told() {
  const messages: string[] = [];
  return { messages, onError: (error: Error) => messages.push(error.message) };
}

const base = (
  report: Record<string, unknown>,
): { id: string; source: { type: string }; report: Record<string, unknown> } => ({
  id: 'r',
  source: { type: 'error' },
  report: { id: 'r', type: 'error', severity: 'medium', ...report },
});

describe('settleLists', () => {
  it('replaces every list, in place, by a plain copy of the same entries; returns the request itself; tells nothing', () => {
    const labels = ['a'];
    const tags = ['t'];
    const request = base({
      labels,
      signatures: ['s'],
      attachments: [{ name: 'n', data: 'd' }],
      userAttachments: [{ name: 'u', data: 'v' }],
      attributes: { tags, plain: 'x', n: 1 },
    });
    const { messages, onError } = told();
    expect(settleLists(request, onError)).toBe(request);
    expect(request.report.labels).toEqual(['a']);
    expect(request.report.labels).not.toBe(labels);
    expect(request.report.signatures).toEqual(['s']);
    expect(request.report.attachments).toEqual([{ name: 'n', data: 'd' }]);
    expect(request.report.userAttachments).toEqual([{ name: 'u', data: 'v' }]);
    const attributes = request.report.attributes as Record<string, unknown>;
    expect(attributes).toEqual({ tags: ['t'], plain: 'x', n: 1 });
    expect(attributes.tags).not.toBe(tags);
    expect(messages).toEqual([]);
  });

  it('drops a list that cannot be kept: a required one emptied, an optional one and an attribute left out; told ONCE', () => {
    const request = base({
      labels: revoked(),
      signatures: long(),
      attachments: revoked(),
      userAttachments: long(),
      attributes: { a: revoked(), b: revoked(), c: long(), kept: 'y' },
    });
    const { messages, onError } = told();
    expect(settleLists(request, onError)).toBe(request);
    expect(request.report).toMatchObject({ labels: [], signatures: [] });
    expect('attachments' in request.report).toBe(false);
    expect('userAttachments' in request.report).toBe(false);
    expect(request.report.attributes).toEqual({ kept: 'y' });
    expect(messages).toEqual([
      'Report lists left out (labels cannot be read; signatures is longer than 1000 entries; attachments cannot be read; ' +
        'userAttachments is longer than 1000 entries; attributes: 2 lists cannot be read; attributes: 1 list is longer than 1000 ' +
        'entries): the report was sent without them',
    ]);
  });

  it('leaves what is not a list, and an absent or null field, as it is (the shape checks tell those)', () => {
    const request = base({ labels: 'x', signatures: null, attributes: { s: 'x' } });
    const { messages, onError } = told();
    expect(settleLists(request, onError)).toBe(request);
    expect(request.report).toMatchObject({ labels: 'x', signatures: null, attributes: { s: 'x' } });
    expect('attachments' in request.report).toBe(false);
    expect(messages).toEqual([]);
  });

  it("a field that is not the report's own enumerable one is not read", () => {
    const report = Object.create({ labels: revoked() }) as Record<string, unknown>;
    Object.defineProperty(report, 'signatures', { value: revoked(), enumerable: false });
    const request = { source: { type: 'error' }, report };
    const { messages, onError } = told();
    expect(settleLists(request, onError)).toBe(request);
    expect(messages).toEqual([]);
  });

  it('what has no readable report, or no report object, is returned as it is', () => {
    const { messages, onError } = told();
    const unreadable = {
      get report(): never {
        throw new Error('report getter');
      },
    };
    expect(settleLists(unreadable, onError)).toBe(unreadable);
    for (const value of [undefined, null, 3, { report: 'x' }, { report: ['a'] }]) {
      expect(settleLists(value, onError)).toBe(value);
    }
    const throwingField = base({});
    Object.defineProperty(throwingField.report, 'labels', {
      enumerable: true,
      get() {
        throw new Error('labels getter');
      },
    });
    expect(settleLists(throwingField, onError)).toBe(throwingField);
    const hostileAttributes = base({
      attributes: new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('ownKeys');
          },
        },
      ),
    });
    expect(settleLists(hostileAttributes, onError)).toBe(hostileAttributes);
    expect(messages).toEqual([]);
  });

  it('a FROZEN report: a copy holding the snapshots, frozen where the original was; the original untouched', () => {
    const labels = ['a'];
    const tags = ['t'];
    const attributes = Object.freeze({ tags, kept: 'y' });
    const report = Object.freeze({
      id: 'r',
      type: 'error',
      labels,
      userAttachments: long(),
      attributes,
    });
    const request = Object.freeze({ id: 'r', source: { type: 'error' }, report });
    const { messages, onError } = told();
    const settled = settleLists(request, onError) as typeof request;
    expect(settled).not.toBe(request);
    expect(settled).toEqual({
      id: 'r',
      source: { type: 'error' },
      report: { id: 'r', type: 'error', labels: ['a'], attributes: { tags: ['t'], kept: 'y' } },
    });
    expect(settled.report.labels).not.toBe(labels);
    expect(settled.report.attributes.tags).not.toBe(tags);
    expect(Object.isFrozen(settled)).toBe(true);
    expect(Object.isFrozen(settled.report)).toBe(true);
    expect(Object.isFrozen(settled.report.attributes)).toBe(true);
    expect(report.labels).toBe(labels); // untouched
    expect(messages).toEqual([
      'Report lists left out (userAttachments is longer than 1000 entries): the report was sent without them',
    ]);
  });

  it('a writable report whose attributes are frozen: only the attributes are copied (unfrozen parents stay unfrozen)', () => {
    const attributes = Object.freeze({ tags: ['t'] });
    const request = base({ labels: ['a'], attributes });
    const settled = settleLists(request, () => {}) as typeof request;
    expect(settled).not.toBe(request);
    expect(Object.isFrozen(settled)).toBe(false);
    expect(Object.isFrozen(settled.report)).toBe(false);
    expect(Object.isFrozen(settled.report.attributes)).toBe(true);
    expect(settled.report.attributes).toEqual({ tags: ['t'] });
    expect(settled.report.attributes).not.toBe(attributes);
  });

  it('a report that REFUSES a write without being frozen (a Proxy), or ignores it: a copy', () => {
    const refusing = base({});
    const target = { id: 'r', labels: ['a'] };
    refusing.report = new Proxy(target, { set: () => false }) as never;
    const settled = settleLists(refusing, () => {}) as typeof refusing;
    expect(settled).not.toBe(refusing);
    expect(settled.report).toEqual({ id: 'r', labels: ['a'] });
    const ignoring = base({});
    ignoring.report = new Proxy({ id: 'r', labels: ['a'] }, { set: () => true }) as never; // claims the write, keeps the old value
    expect(settleLists(ignoring, () => {})).not.toBe(ignoring);
    const deleting = base({});
    deleting.report = new Proxy(
      { id: 'r', attachments: revoked() },
      { deleteProperty: () => false },
    ) as never;
    const copied = settleLists(deleting, () => {}) as typeof deleting;
    expect('attachments' in copied.report).toBe(false);
    const throwing = base({});
    throwing.report = new Proxy(
      { id: 'r', labels: ['a'] },
      {
        set: () => {
          throw new Error('set trap');
        },
      },
    ) as never;
    const replaced = settleLists(throwing, () => {}) as typeof throwing;
    expect(replaced).not.toBe(throwing); // a write that THROWS is refused like one that answers false
    expect(replaced.report).toEqual({ id: 'r', labels: ['a'] });
  });

  it('a report whose copy throws (a getter it holds) goes on as it is', () => {
    const request = base({});
    const report = Object.freeze(
      Object.defineProperties({ labels: ['a'] } as Record<string, unknown>, {
        boom: {
          enumerable: true,
          get() {
            throw new Error('copy getter');
          },
        },
      }),
    );
    (request as { report: unknown }).report = report;
    expect(settleLists(request, () => {})).toBe(request);
  });
});

describe("createReportingRequest: the application's lists, snapshotted on entry", () => {
  it("copies each list (later edits of the application's list never reach the report)", () => {
    const labels = ['a'];
    const signatures = ['s'];
    const attachments = [{ name: 'n', data: 'd' }];
    const userAttachments = [{ name: 'u', data: 'v' }];
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      labels,
      signatures,
      attachments,
      userAttachments,
    });
    labels.push('later');
    expect(request.report).toMatchObject({
      labels: ['a'],
      signatures: ['s'],
      attachments: [{ name: 'n', data: 'd' }],
      userAttachments: [{ name: 'u', data: 'v' }],
    });
    expect(request.report.signatures).not.toBe(signatures);
    expect(request.report.attachments).not.toBe(attachments);
  });

  it('a list that cannot be kept is left out (labels, signatures: none), told once; never thrown', () => {
    const { messages, onError } = told();
    const request = createReportingRequest(
      {
        source: { type: 'code_upload' },
        labels: revoked() as string[],
        signatures: long() as string[],
        attachments: revoked() as never,
        userAttachments: revoked() as never,
      },
      undefined,
      onError,
    );
    expect(request.report.labels).toEqual([]);
    expect(request.report.signatures).toEqual([]);
    expect('attachments' in request.report).toBe(false);
    expect('userAttachments' in request.report).toBe(false);
    expect(messages).toEqual([
      'Report lists left out (attachments cannot be read; userAttachments cannot be read; labels cannot be read; signatures is longer ' +
        'than 1000 entries): the report was sent without them',
    ]);
    // No sink: still never thrown.
    expect(() =>
      createReportingRequest({ source: { type: 'code_upload' }, labels: revoked() as string[] }),
    ).not.toThrow();
  });

  it('what is not a list is kept as it is (assembly tells it); nothing told', () => {
    const { messages, onError } = told();
    const request = createReportingRequest(
      { source: { type: 'code_upload' }, labels: 'x' as never },
      undefined,
      onError,
    );
    expect(request.report.labels).toBe('x');
    expect(messages).toEqual([]);
  });
});

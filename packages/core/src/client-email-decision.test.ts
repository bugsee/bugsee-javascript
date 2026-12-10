import { ObjectDefineProperty } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { createClient } from './client';
import { DetectionProviderBase } from './detection-provider-base';
import {
  createReportingRequest,
  emailSettled,
  type ReportingRequest,
  settleEmail,
} from './reporting';

// #335: a client that forwards its reports (an Electron renderer: `triggerPipeline`) marks a request email-settled ONLY when its filters
// DECIDED the email: the report had one when `before` was shown it (the user identifier filled in, or its own, '' included), or `before`
// left one. A request with none that stays none is NOT marked, so the receiving side fills in its own user identifier.

function setup(before?: (request: ReportingRequest) => unknown) {
  const seen: ReportingRequest[] = [];
  const client = createClient({
    triggerPipeline: {
      report: async (request: ReportingRequest) => {
        seen.push(request);
        return { ok: true };
      },
      accepts: () => true,
    } as never,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  client.launch();
  if (before !== undefined) client.setReportHandler({ before: before as never });
  return { client, seen };
}

describe('email decision marking', () => {
  it('no user, no handler: not marked', async () => {
    const { client, seen } = setup();
    await client.logException(new Error('x'));
    expect(seen).toHaveLength(1);
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(false);
  });

  it('a user identifier filled in: marked', async () => {
    const { client, seen } = setup();
    client.setUserIdentifier('u@example.com');
    await client.logException(new Error('x'));
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(true);
  });

  it('a `before` that removes the filled-in email: marked (removal is a decision)', async () => {
    const { client, seen } = setup((request) => {
      delete request.report.email;
      return request;
    });
    client.setUserIdentifier('u@example.com');
    await client.logException(new Error('x'));
    expect((seen[0] as ReportingRequest).report.email).toBeUndefined();
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(true);
  });

  it('a `before` that sets an email (none before): marked', async () => {
    const { client, seen } = setup((request) => {
      request.report.email = 'b@example.com';
      return request;
    });
    await client.logException(new Error('x'));
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(true);
  });

  it('a `before` returning a copy that leaves the email alone: not marked; with one set: marked', async () => {
    const plain = setup((request) => ({ ...request, report: { ...request.report } }));
    await plain.client.logException(new Error('x'));
    expect(emailSettled(plain.seen[0] as ReportingRequest)).toBe(false);
    const set = setup((request) => ({
      ...request,
      report: { ...request.report, email: 'c@example.com' },
    }));
    await set.client.logException(new Error('x'));
    expect(emailSettled(set.seen[0] as ReportingRequest)).toBe(true);
  });

  it('a returned request whose report becomes unreadable at ANY later read: still sent, never marked', async () => {
    // Which read is the one that decides the mark depends on how many checks come first, so every point is tried: whichever it is, the
    // report is sent, and with no email anywhere it is not marked (an unreadable email is no email).
    for (let from = 1; from <= 12; from++) {
      let returned = false;
      let reads = 0;
      const { client, seen } = setup((request) => {
        const copy = { ...request };
        ObjectDefineProperty(copy, 'report', {
          enumerable: true,
          get() {
            if (returned && ++reads >= from) throw new Error('hostile');
            return request.report;
          },
        });
        returned = true;
        return copy;
      });
      await client.logException(new Error('x'));
      expect(seen).toHaveLength(1);
      expect(emailSettled(seen[0] as ReportingRequest)).toBe(false);
    }
  });

  it('a `before` that sets the email to null (none) is no decision: not marked', async () => {
    const { client, seen } = setup((request) => {
      (request.report as { email?: unknown }).email = null;
      return request;
    });
    await client.logException(new Error('x'));
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(false);
  });

  it('a request that ARRIVES settled (an earlier pass removed its email) stays settled, with none filled in', () => {
    class Feeder extends DetectionProviderBase {
      readonly name = 'feeder';
      feed(request: ReportingRequest): void {
        this.handleReportingRequest(request);
      }
      protected onStart(): void {}
    }
    const feeder = new Feeder();
    // `before` returns a COPY, which carries no mark of its own: the mark is the filters' to carry over.
    const { client, seen } = setup((request) => ({ ...request, report: { ...request.report } }));
    client.setUserIdentifier('u@example.com');
    client.addDetectionProvider(feeder);
    client.stop();
    client.launch();
    feeder.feed(
      settleEmail({
        ...createReportingRequest({ source: { type: 'error', mechanism: 'programmatic' } }),
      }),
    );
    const sent = seen.at(-1) as ReportingRequest;
    expect(sent.report.email).toBeUndefined();
    expect(emailSettled(sent)).toBe(true);
  });

  it('the mark follows the request into the new object an async `after` makes the pipeline send', async () => {
    const { client, seen } = setup();
    client.setUserIdentifier('u@example.com');
    client.setReportHandler({
      before: (request: ReportingRequest) => {
        delete request.report.email;
        return request;
      },
      after: async () => {},
    } as never);
    await client.logException(new Error('x'));
    const sent = seen[0] as ReportingRequest;
    expect(sent.report.email).toBeUndefined();
    expect(emailSettled(sent)).toBe(true);
  });

  it('the mark follows a request submitted a second time (it goes on as a copy)', () => {
    class Feeder extends DetectionProviderBase {
      readonly name = 'feeder';
      feed(request: ReportingRequest): void {
        this.handleReportingRequest(request);
      }
      protected onStart(): void {}
    }
    const feeder = new Feeder();
    const { client, seen } = setup();
    client.addDetectionProvider(feeder);
    client.stop();
    client.launch();
    // A `before`-removed email on a forwarding client: the request is settled, with none.
    const request = settleEmail(
      createReportingRequest({ source: { type: 'error', mechanism: 'programmatic' } }),
    );
    feeder.feed(request);
    feeder.feed(request);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(true);
    expect(emailSettled(seen[1] as ReportingRequest)).toBe(true);
  });

  it('the mark follows a fixed object a `before` returns for two reports (the second goes on as a copy)', async () => {
    let fixed: ReportingRequest | undefined;
    const { client, seen } = setup((request) => {
      delete request.report.email;
      fixed ??= request;
      return fixed;
    });
    client.setUserIdentifier('u@example.com');
    await client.logException(new Error('one'));
    await client.logException(new Error('two'));
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
    expect(emailSettled(seen[0] as ReportingRequest)).toBe(true);
    expect(emailSettled(seen[1] as ReportingRequest)).toBe(true);
  });
});

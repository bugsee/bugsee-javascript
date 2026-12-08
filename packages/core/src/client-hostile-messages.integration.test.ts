import { strFromU8, unzipSync } from '@bugsee/util';
import { describe, expect, it } from 'vitest';
import { CaptureDataEntryBase } from './capture-data-entry';
import { createClient } from './client';

// Round 21, item 2: the message of a value the application threw was read unguarded where the SDK told about it. An Error whose
// `message` getter throws then escaped the very catch that was containing it, and the whole report was lost (`upload` answered
// `{ ok: false }`, nothing was sent). Every such read goes through the one guarded, bounded `messageText`.

/** An Error instance whose `message` getter throws. */
const evilError = (): Error =>
  Object.create(Error.prototype, {
    message: {
      get() {
        throw new Error('inner');
      },
    },
  });

function setup(options: Record<string, unknown> = {}) {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    reportMarkers: { store: { put: () => {}, list: () => [], remove: () => {} }, generation: 1 },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => {
      try {
        errors.push(String((error as Error).message));
      } catch {
        errors.push('(the told error itself is unreadable)');
      }
    },
    ...options,
  });
  client.launch();
  const files = (index = 0): Record<string, Uint8Array> =>
    unzipSync((sent[index] as { body: Uint8Array }).body);
  return { client, sent, errors, files };
}

describe('a thrown value whose message getter throws never costs the report', () => {
  it('an attachment getter throwing one: only that attachment is dropped, told once; the report and the others are sent', async () => {
    const { client, sent, errors, files } = setup();
    client.setReportHandler({
      before: (request) => {
        request.report.userAttachments = [
          {
            get name(): string {
              throw evilError();
            },
            data: 'x',
          } as never,
          { name: 'ok', data: 'y' },
        ];
        return request;
      },
    });
    const result = await client.upload({ summary: 's' } as never);
    expect(result).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    const manifest = JSON.parse(strFromU8(files()['manifest.json'] as Uint8Array)) as {
      files: Array<{ type: string; name?: string }>;
    };
    expect(manifest.files.filter((f) => f.type === 'attachment').map((f) => f.name)).toEqual([
      'ok',
    ]);
    expect(errors).toEqual(['Report attachment (unreadable) dropped: unreadable']);
  });

  it('a ReportHandler whose hook getter throws one: told once as an unknown error, reports sent without it', async () => {
    const { client, sent, errors } = setup();
    client.setReportHandler(
      new Proxy(
        {},
        {
          get() {
            throw evilError();
          },
        },
      ) as never,
    );
    await client.logException(new Error('one'));
    await client.logException(new Error('two'));
    expect(sent).toHaveLength(2);
    expect(errors).toEqual([
      'ReportHandler cannot be read (unknown error): reports are sent without it',
    ]);
  });

  it('a stream encoder throwing one on a record: the report is still built and sent', async () => {
    const { client, sent, errors, files } = setup({
      reportSnapshots: [() => [new CaptureDataEntryBase('replay', 0, { e: 1 })]],
      streamEncoders: {
        replay: {
          begin: () => ({
            write: () => {
              throw evilError();
            },
            end: () => [],
          }),
        },
      },
    });
    await client.logException(new Error('x'));
    expect(sent).toHaveLength(1);
    expect(Object.keys(files())).toContain('request.json');
    expect(errors).toEqual(['(the told error itself is unreadable)']);
  });
});

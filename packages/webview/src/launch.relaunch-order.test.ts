import { describe, expect, it } from 'vitest';
import { launchWithSeams as launch } from './launch';

// #863, through the real client: a host stops the SDK and launches it again from its `onError`, while the first client is in the middle of
// handing held rows to the native sink. Both clients use the same sink, so what native sees is the order of these strings.
describe('launch: a stop and relaunch from onError during a flush (#863)', () => {
  it('puts every row of the old session, its bye included, on the wire before the new hello', async () => {
    const posted: string[] = [];
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const carrier = {};
    let first: ReturnType<typeof launch> | undefined;
    let second: ReturnType<typeof launch> | undefined;
    const onError = (): void => {
      if (second !== undefined || first === undefined) {
        return;
      }
      void first.stop();
      second = launch('second', { global, carrier });
      second.log('new-row');
    };
    first = launch('first', { global, carrier, onError });
    first.log('old-row-1'); // no sink yet: held, after the hello
    first.log('old-row-2');

    let failed = false;
    global.BugseeBridge = {
      post: (raw) => {
        if (!failed && raw.includes('old-row-1')) {
          failed = true;
          throw new Error('down');
        }
        posted.push(raw);
      },
    };
    first.log('old-row-3'); // flushes the held rows; the first row's failure relaunches

    const marks = posted.flatMap((raw) => {
      const kind = (JSON.parse(raw) as { k: string }).k;
      if (kind === 'hello' || kind === 'bye') return [kind];
      const row = /old-row-\d|new-row/.exec(raw)?.[0];
      return row === undefined ? [] : [row];
    });
    expect(marks).toEqual(['hello', 'old-row-2', 'old-row-3', 'bye', 'hello', 'new-row']);
    await (second as ReturnType<typeof launch> | undefined)?.stop();
  });

  // The new client's `hello` is posted INSIDE its `launch()`, and that post finishes the old flush. A `launch()` called while one is running is
  // ignored as a repeat (#878), so an old row's failure must not be reported from in there: a relaunch from it would be lost.
  it('reports an old row that fails there only after the new launch() has returned, so a relaunch from it is one', async () => {
    const posted: string[] = [];
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const carrier = {};
    const reports: string[] = [];
    let launching = false;
    let launches = 0;
    let client: ReturnType<typeof launch> | undefined;
    const onError = (error: unknown): void => {
      reports.push(`${(error as Error).message}${launching ? ' inside launch()' : ''}`);
      if (client === undefined || launches >= 2) {
        return;
      }
      void client.stop();
      launches += 1;
      launching = true;
      client = launch(`next-${launches}`, { global, carrier, onError });
      launching = false;
    };
    client = launch('first', { global, carrier, onError });
    client.log('old-row-1');
    client.log('old-row-2');
    global.BugseeBridge = {
      post: (raw) => {
        const row = /old-row-[12]/.exec(raw)?.[0];
        if (row !== undefined) {
          throw new Error(row);
        }
        posted.push(raw);
      },
    };
    client.log('old-row-3');

    expect(reports).toEqual(['old-row-1', 'old-row-2']);
    client.log('from-the-last-client');
    const marks = posted.flatMap((raw) => {
      const kind = (JSON.parse(raw) as { k: string }).k;
      if (kind === 'hello' || kind === 'bye') return [kind];
      const row = /old-row-\d|from-the-last-client/.exec(raw)?.[0];
      return row === undefined ? [] : [row];
    });
    expect(marks).toEqual([
      'hello',
      'old-row-3',
      'bye',
      'hello',
      'bye',
      'hello',
      'from-the-last-client',
    ]);
    await client.stop();
  });
});

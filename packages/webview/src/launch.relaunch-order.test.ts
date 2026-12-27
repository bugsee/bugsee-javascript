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
});

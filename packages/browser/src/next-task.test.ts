import { describe, expect, it } from 'vitest';
import { nextTask } from './next-task';

describe('nextTask: resolves in a LATER task than its caller', () => {
  it('a MessageChannel message: after this task AND after its microtasks', async () => {
    const order: string[] = [];
    const done = nextTask().then(() => order.push('next task'));
    queueMicrotask(() => order.push('microtask'));
    void Promise.resolve().then(() => order.push('promise job'));
    order.push('sync');
    await done;
    expect(order).toEqual(['sync', 'microtask', 'promise job', 'next task']);
  });

  it('uses the given global MessageChannel (posts one message, closes both ports)', async () => {
    const events: string[] = [];
    class FakeChannel {
      port1 = {
        onmessage: null as null | (() => void),
        close: () => events.push('close1'),
      };
      port2 = {
        postMessage: (data: unknown) => {
          events.push(`post:${String(data)}`);
          setTimeout(() => this.port1.onmessage?.(), 0);
        },
        close: () => events.push('close2'),
      };
    }
    await nextTask({ MessageChannel: FakeChannel as never, setTimeout: undefined as never });
    expect(events).toEqual(['post:null', 'close1', 'close2']);
  });

  it('without MessageChannel: a 0 ms timer', async () => {
    const delays: unknown[] = [];
    await nextTask({
      setTimeout: ((cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
      }) as never,
    });
    expect(delays).toEqual([0]);
  });

  it('with neither (a stripped global): resolves on a microtask, never hangs', async () => {
    await expect(nextTask({})).resolves.toBeUndefined();
  });

  it('a MessageChannel that throws falls back to the timer; a timer that throws resolves at once', async () => {
    const delays: unknown[] = [];
    await nextTask({
      MessageChannel: class {
        constructor() {
          throw new Error('blocked');
        }
      } as never,
      setTimeout: ((cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
      }) as never,
    });
    expect(delays).toEqual([0]);
    await expect(
      nextTask({
        setTimeout: (() => {
          throw new Error('no timers');
        }) as never,
      }),
    ).resolves.toBeUndefined();
  });
});

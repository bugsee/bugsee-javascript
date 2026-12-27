import { describe, expect, it, vi } from 'vitest';
import {
  type DoorbellPort,
  type LatePortState,
  listenForLatePort,
  ringDoorbell,
  type sameToken,
} from './late-port';

const TOKEN = 'dG9rZW4tdG9rZW4tdG9rZW4';

const target = () => {
  const handlers: Array<{ fn: (e: unknown) => void; capture: boolean | undefined }> = [];
  return {
    handlers,
    global: {
      addEventListener: (_t: string, fn: (e: unknown) => void, capture?: boolean) =>
        void handlers.push({ fn, capture }),
      removeEventListener: (_t: string, fn: (e: unknown) => void, capture?: boolean) => {
        // like a browser: a listener is only removed with the SAME capture flag it was added with
        const i = handlers.findIndex((h) => h.fn === fn && h.capture === capture);
        if (i >= 0) handlers.splice(i, 1);
      },
    },
    fire: (event: unknown) => {
      for (const h of [...handlers]) h.fn(event);
    },
  };
};
const port = (): DoorbellPort & { sent: unknown[] } => {
  const sent: unknown[] = [];
  return { sent, postMessage: (m: unknown) => void sent.push(m) };
};
const good = (p: DoorbellPort) => ({ data: TOKEN, origin: '', source: null, ports: [p] });

describe('listenForLatePort', () => {
  const setup = (onError?: (e: unknown) => void) => {
    const t = target();
    const state: LatePortState = { adopted: false };
    let adopted = 0;
    const stop = listenForLatePort({
      global: t.global,
      token: TOKEN,
      state,
      onAdopted: () => {
        adopted += 1;
      },
      ...(onError !== undefined ? { onError } : {}),
    });
    return { t, state, stop, adopted: () => adopted };
  };

  it('listens in the capture phase and adopts the first event that carries the token and passes the filter', () => {
    const s = setup();
    expect(s.t.handlers.map((h) => h.capture)).toEqual([true]);
    const p = port();
    s.t.fire(good(p));
    expect(s.state).toEqual({ adopted: true, port: p });
    expect(s.adopted()).toBe(1);
    expect(s.t.handlers).toHaveLength(0); // the listener is removed
  });

  it('never adopts a second port: a listener that could not be removed still refuses, and an adopted page gets no listener', () => {
    const handlers: Array<(e: unknown) => void> = [];
    const state: LatePortState = { adopted: false };
    let adopted = 0;
    listenForLatePort({
      global: {
        addEventListener: (_t: string, fn: (e: unknown) => void) => void handlers.push(fn),
        removeEventListener: () => {}, // a page that made removal a no-op
      },
      token: TOKEN,
      state,
      onAdopted: () => {
        adopted += 1;
      },
    });
    const first = port();
    handlers[0]?.(good(first));
    handlers[0]?.(good(port()));
    expect(state.port).toBe(first);
    expect(adopted).toBe(1);
    const again = target();
    listenForLatePort({
      global: again.global,
      token: TOKEN,
      state,
      onAdopted: () => {},
    });
    expect(again.handlers).toHaveLength(0);
  });

  it('records the adopted port without running a setter a page planted on Object.prototype (#859)', () => {
    const t = target();
    const state: LatePortState = { adopted: false }; // an ordinary object: `state.port = ...` would walk to the prototype
    const seen: unknown[] = [];
    Object.defineProperty(Object.prototype, 'port', {
      configurable: true,
      get: () => undefined,
      set(value: unknown) {
        seen.push(value);
      },
    });
    const p = port();
    try {
      listenForLatePort({ global: t.global, token: TOKEN, state, onAdopted: () => {} });
      t.fire(good(p));
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>).port;
    }
    expect(seen).toEqual([]);
    expect(state.port).toBe(p);
    expect(state.adopted).toBe(true);
  });

  it('ignores page traffic that does not carry the token, silently', () => {
    const errors: unknown[] = [];
    const s = setup((e) => errors.push(e));
    s.t.fire({ data: 'hello', origin: '', source: null, ports: [port()] });
    s.t.fire({ data: { token: TOKEN }, origin: '', source: null, ports: [port()] });
    s.t.fire({ data: `${TOKEN}x`, origin: '', source: null, ports: [port()] });
    s.t.fire({ data: TOKEN.slice(1), origin: '', source: null, ports: [port()] });
    s.t.fire({ data: `x${TOKEN.slice(1)}`, origin: '', source: null, ports: [port()] }); // same length, one char off
    s.t.fire({ data: `${TOKEN.slice(0, -1)}x`, origin: '', source: null, ports: [port()] }); // the LAST char off
    expect(s.state.adopted).toBe(false);
    expect(errors).toEqual([]);
    expect(s.t.handlers).toHaveLength(1);
  });

  it('rejects a token-bearing event with a page origin, a window source or no port, reporting once, and keeps listening', () => {
    const errors: unknown[] = [];
    const s = setup((e) => errors.push(e));
    s.t.fire({ ...good(port()), origin: 'https://evil.test' });
    s.t.fire({ ...good(port()), source: {} });
    s.t.fire({ data: TOKEN, origin: '', source: null, ports: [] });
    s.t.fire({ data: TOKEN, origin: '', source: null });
    expect(s.state.adopted).toBe(false);
    expect(errors).toEqual([{ kind: 'late_port_rejected', reason: 'origin' }]); // once per launch
    expect(s.t.handlers).toHaveLength(1);
    s.t.fire(good(port()));
    expect(s.state.adopted).toBe(true);
  });

  it('reports each reason class distinctly (a fresh listener each)', () => {
    for (const [event, reason] of [
      [{ ...good(port()), source: {} }, 'source'],
      [{ data: TOKEN, origin: '', source: null, ports: [] }, 'port'],
      [{ data: TOKEN, origin: '', source: null, ports: [3] }, 'port'],
    ] as const) {
      const errors: unknown[] = [];
      const s = setup((e) => errors.push(e));
      s.t.fire(event);
      expect(errors).toEqual([{ kind: 'late_port_rejected', reason }]);
    }
  });

  it('a hostile event object (throwing getters) is not adopted and does not throw', () => {
    const s = setup();
    const hostile = {
      get data(): unknown {
        throw new Error('hostile');
      },
    };
    expect(() => s.t.fire(hostile)).not.toThrow();
    expect(s.state.adopted).toBe(false);
  });

  it('a throwing host onError is contained', () => {
    const s = setup(() => {
      throw new Error('host');
    });
    expect(() => s.t.fire({ ...good(port()), origin: 'x' })).not.toThrow();
  });

  it('stop() removes the listener before adoption and is idempotent', () => {
    const s = setup();
    s.stop();
    s.stop();
    expect(s.t.handlers).toHaveLength(0);
    s.t.fire(good(port()));
    expect(s.state.adopted).toBe(false);
  });

  it('tolerates a global without event listeners and reports a throwing addEventListener', () => {
    const state: LatePortState = { adopted: false };
    expect(() =>
      listenForLatePort({ global: {}, token: TOKEN, state, onAdopted: () => {} })(),
    ).not.toThrow();
    expect(() =>
      listenForLatePort({ global: undefined, token: TOKEN, state, onAdopted: () => {} }),
    ).not.toThrow();
    const errors: unknown[] = [];
    const boom = new Error('x');
    listenForLatePort({
      global: {
        addEventListener: () => {
          throw boom;
        },
      },
      token: TOKEN,
      state,
      onAdopted: () => {},
      onError: (e) => errors.push(e),
    });
    expect(errors).toEqual([boom]);
    expect(() =>
      listenForLatePort({
        global: {
          addEventListener: () => {
            throw boom;
          },
        },
        token: TOKEN,
        state,
        onAdopted: () => {},
        onError: () => {
          throw new Error('host');
        },
      }),
    ).not.toThrow();
  });

  it('removeEventListener that throws is contained', () => {
    const state: LatePortState = { adopted: false };
    const stop = listenForLatePort({
      global: {
        addEventListener: () => {},
        removeEventListener: () => {
          throw new Error('x');
        },
      },
      token: TOKEN,
      state,
      onAdopted: () => {},
    });
    expect(() => stop()).not.toThrow();
  });
});

describe('ringDoorbell', () => {
  it('posts exactly the string "1" through the pinned postMessage on the adopted port', () => {
    const p = port();
    const calls: unknown[][] = [];
    ringDoorbell({ adopted: true, port: p }, function (this: unknown, m: unknown) {
      calls.push([this, m]);
    });
    expect(calls).toEqual([[p, '1']]);
  });

  it('does nothing without a port or without a pinned postMessage, and never throws', () => {
    expect(() => ringDoorbell({ adopted: false }, () => {})).not.toThrow();
    expect(() => ringDoorbell({ adopted: true, port: port() }, undefined)).not.toThrow();
    expect(() =>
      ringDoorbell({ adopted: true, port: port() }, () => {
        throw new Error('closed');
      }),
    ).not.toThrow();
  });

  it('uses the real pinned MessagePort.prototype.postMessage even after the page replaced it and the instance method', async () => {
    const real = (globalThis as { MessagePort?: unknown }).MessagePort;
    if (typeof real !== 'function') {
      return; // plain Node without MessagePort: the pinned reference is undefined and the call is a no-op
    }
    const { port1, port2 } = new MessageChannel();
    const seen: unknown[] = [];
    port2.onmessage = (e: MessageEvent) => {
      seen.push(e.data);
    };
    const proto = (real as { prototype: { postMessage: unknown } }).prototype;
    const original = proto.postMessage;
    proto.postMessage = () => {
      throw new Error('page replaced the prototype method');
    };
    (port1 as unknown as { postMessage: unknown }).postMessage = () => {
      throw new Error('page replaced the instance method');
    };
    try {
      ringDoorbell({ adopted: true, port: port1 as unknown as DoorbellPort });
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      proto.postMessage = original;
      port1.close();
      port2.close();
    }
    expect(seen).toEqual(['1']);
  });

  it('stops propagation of the adopted event so later listeners do not see the token or the port', () => {
    const adoptWith = (stopImmediatePropagation: () => void): LatePortState => {
      const t = target();
      const state: LatePortState = { adopted: false };
      listenForLatePort({ global: t.global, token: TOKEN, state, onAdopted: () => {} });
      t.fire({ ...good(port()), stopImmediatePropagation });
      return state;
    };
    let stopped = 0;
    adoptWith(() => {
      stopped += 1;
    });
    expect(stopped).toBe(1);
    const hostile = adoptWith(() => {
      throw new Error('x');
    });
    expect(hostile.adopted).toBe(true); // a hostile event object cannot undo the adoption
  });
});

describe('sameToken is constant-time (#878)', () => {
  const TOKEN = 'dG9rZW4tdG9rZW4tdG9rZW4';

  /** The positions read through the `charCodeAt` the module pins when it is evaluated (a fresh copy, loaded with a counting one in place). */
  const load = async (seen: number[]): Promise<typeof sameToken> => {
    const original = String.prototype.charCodeAt;
    String.prototype.charCodeAt = function (this: string, index: number): number {
      seen.push(index);
      return Reflect.apply(original, this, [index]) as number;
    };
    try {
      vi.resetModules();
      return (await import('./late-port')).sameToken;
    } finally {
      String.prototype.charCodeAt = original;
    }
  };

  it('reads every position of both strings whether the first, the last or no character differs', async () => {
    const seen: number[] = [];
    const compare = await load(seen);
    const both = Array.from({ length: TOKEN.length }, (_, i) => [i, i]).flat();
    for (const [given, equal] of [
      [`X${TOKEN.slice(1)}`, false],
      [`${TOKEN.slice(0, -1)}X`, false],
      [TOKEN, true],
    ] as const) {
      seen.length = 0;
      expect(compare(given, TOKEN)).toBe(equal);
      expect(seen).toEqual(both);
    }
  });

  it('refuses a non-string or a different length without comparing', async () => {
    const seen: number[] = [];
    const compare = await load(seen);
    seen.length = 0;
    expect(compare(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(compare(42, TOKEN)).toBe(false);
    expect(seen).toEqual([]);
  });
});

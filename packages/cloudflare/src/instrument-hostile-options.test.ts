import {
  type Bugsee,
  createEdgeRequestContextStore,
  EdgeContextStoreToken,
} from '@bugsee/vercel-edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instrumentDurableObject } from './instrument-durable-object';
import * as cfLaunch from './launch';
import { withBugsee } from './with-bugsee';

// Review round 22 (item 1): `instrumentDurableObject` and `withBugsee` read their third (options) argument raw. Both run at a module's
// TOP LEVEL (the export is built at import), so a revoked Proxy threw out of the Worker's module evaluation. Read ONCE, guarded now: a
// hostile argument is no options, and an options class's #private-backed getters are read with the instance as receiver.

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
class RpcOptions {
  readonly #rpc = true;
  get instrumentRpcMethods(): boolean {
    return this.#rpc;
  }
}

function fakeClient() {
  const store = createEdgeRequestContextStore();
  const client = {
    logException: vi.fn(async () => ({ ok: true })),
    flush: vi.fn(async () => true),
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, store };
}
const ctxStub = () => ({ waitUntil: vi.fn() });

afterEach(() => vi.restoreAllMocks());

/** A class with an RPC method `add`, recording whether it ran inside a Bugsee context. */
function entrypoint(store: ReturnType<typeof fakeClient>['store']) {
  const seen: boolean[] = [];
  class Target {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
    async add(a: number, b: number): Promise<number> {
      seen.push(store.getCurrent() !== undefined);
      return a + b;
    }
  }
  return { Target, seen };
}

type Instrument = (token: string, target: unknown, options: never) => unknown;
describe.each([
  ['instrumentDurableObject', instrumentDurableObject as unknown as Instrument],
  ['withBugsee', withBugsee as unknown as Instrument],
] as const)('%s with a hostile options argument (round 22)', (_name, instrument) => {
  it('a revoked Proxy: never throws; it is no options (RPC methods are not instrumented)', async () => {
    const { client, store } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const { Target, seen } = entrypoint(store);
    let Instrumented: typeof Target | undefined;
    expect(() => {
      Instrumented = instrument('tok', Target, revoked() as never) as typeof Target;
    }).not.toThrow();
    const Built = Instrumented as typeof Target;
    expect(await new Built(ctxStub(), {}).add(2, 3)).toBe(5);
    expect(seen).toEqual([false]);
  });

  it('an options CLASS: its #private-backed `instrumentRpcMethods` getter is honoured', async () => {
    const { client, store } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const { Target, seen } = entrypoint(store);
    const Instrumented = instrument('tok', Target, new RpcOptions() as never) as typeof Target;
    expect(await new Instrumented(ctxStub(), {}).add(2, 3)).toBe(5);
    expect(seen).toEqual([true]); // ran inside the Bugsee context the RPC instrumentation opens
  });
});

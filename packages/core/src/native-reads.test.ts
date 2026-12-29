import { afterEach, describe, expect, it, vi } from 'vitest';

// The engine is stood in for: functions that print as the engine's own, by a `toString` in place before the module loads.
const toStringOfEngine = Function.prototype.toString;

const GETTERS = [
  ['MutationRecord', 'type'],
  ['MutationRecord', 'target'],
  ['MutationRecord', 'addedNodes'],
  ['MutationRecord', 'removedNodes'],
  ['Element', 'localName'],
  ['Element', 'shadowRoot'],
  ['NodeList', 'length'],
] as const;
const METHODS = ['querySelector', 'querySelectorAll'] as const;

type Spelling = (name: string, getter: boolean) => string;
const chromium: Spelling = (name, getter) =>
  `function ${getter ? 'get ' : ''}${name}() { [native code] }`;
const webkit: Spelling = (name) => `function ${name}() {\n    [native code]\n}`;

interface Engine {
  protos: Record<'MutationRecord' | 'Element' | 'NodeList', object>;
  querySelector: unknown;
}

/** Puts a DOM's prototypes on `globalThis`; `printed` says what each member prints as. */
const engine = (
  spelling: Spelling,
  lie?: { member?: string; all?: boolean; name?: string; called?: string },
) => {
  const printed = new Map<unknown, string>();
  const protos = { MutationRecord: {}, Element: {}, NodeList: {} };
  const named = (fn: object, name: string): void => {
    Object.defineProperty(fn, 'name', { value: name, configurable: true });
  };
  for (const [holder, name] of GETTERS) {
    const get = () => undefined;
    named(get, lie?.name === name ? `bound get ${name}` : `get ${name}`);
    printed.set(get, spelling(name, true));
    Object.defineProperty(protos[holder], name, { get, configurable: true });
  }
  for (const name of METHODS) {
    const value = () => undefined;
    named(value, name);
    printed.set(value, spelling(name, false));
    Object.defineProperty(protos.Element, name, { value, configurable: true, writable: true });
  }
  printed.set(Function.prototype.call, spelling('call', false));
  if (lie?.member !== undefined) {
    const at = lie.member;
    const descriptor =
      Object.getOwnPropertyDescriptor(protos.Element, at) ??
      Object.getOwnPropertyDescriptor(protos.NodeList, at) ??
      Object.getOwnPropertyDescriptor(protos.MutationRecord, at);
    printed.delete(descriptor?.get ?? descriptor?.value);
  }
  const fake = function lyingToString(this: unknown): string {
    if (lie?.all === true) return `function ${(this as { name: string }).name}() { [native code] }`;
    if (this === fake) return spelling('toString', false);
    return printed.get(this) ?? toStringOfEngine.call(this);
  };
  Object.defineProperty(fake, 'name', { value: lie?.called ?? 'toString' });
  Function.prototype.toString = fake;
  // (constructors, as the runner asks `instanceof Element` while they stand in)
  const holder = (prototype: object) => Object.assign(() => undefined, { prototype });
  vi.stubGlobal('MutationRecord', holder(protos.MutationRecord));
  vi.stubGlobal('Element', holder(protos.Element));
  vi.stubGlobal('NodeList', holder(protos.NodeList));
  return {
    protos,
    querySelector: Object.getOwnPropertyDescriptor(protos.Element, 'querySelector')?.value,
  } satisfies Engine;
};

const load = async () => {
  vi.resetModules();
  const module = await import('./native-reads');
  Function.prototype.toString = toStringOfEngine;
  return module;
};

afterEach(() => {
  Function.prototype.toString = toStringOfEngine;
  vi.unstubAllGlobals();
});

describe('engineNodeCheck: is nothing but the engine run by the reads of a batch', () => {
  it.each([
    ['Chromium', chromium],
    ['WebKit and Firefox', webkit],
  ])('passes a node with the engine query, as %s prints its members', async (_, spelling) => {
    const dom = engine(spelling);
    const { engineNodeCheck } = await load();
    const check = engineNodeCheck();
    expect(check?.({ querySelector: dom.querySelector })).toBe(true);
    expect(check?.({ querySelector: () => null })).toBe(false);
    expect(check?.({})).toBe(false);
  });

  it('fails a node whose query cannot be read', async () => {
    engine(chromium);
    const { engineNodeCheck } = await load();
    const node = {
      get querySelector(): unknown {
        throw new Error('no');
      },
    };
    expect(engineNodeCheck()?.(node)).toBe(false);
  });

  it.each([
    ...GETTERS.map(([, name]) => name),
    ...METHODS,
  ])('is off where %s does not print as native when the script loads', async (member) => {
    engine(chromium, { member });
    const { engineNodeCheck } = await load();
    expect(engineNodeCheck()).toBeUndefined();
  });

  it('is off where a member goes by another name (a bound function in WebKit)', async () => {
    engine(webkit, { name: 'target' });
    const { engineNodeCheck } = await load();
    expect(engineNodeCheck()).toBeUndefined();
  });

  it('is off where toString calls every function native', async () => {
    engine(chromium, { all: true });
    const { engineNodeCheck } = await load();
    expect(engineNodeCheck()).toBeUndefined();
  });

  it('takes a toString that goes by another name, as minified zone.js leaves it', async () => {
    const dom = engine(chromium, { called: '_' });
    const { engineNodeCheck } = await load();
    expect(engineNodeCheck()?.({ querySelector: dom.querySelector })).toBe(true);
  });

  it('is off where there is no DOM', async () => {
    const { engineNodeCheck } = await load();
    expect(engineNodeCheck()).toBeUndefined();
  });

  it.each([
    ...GETTERS,
    ...METHODS.map((name) => ['Element', name] as const),
  ])('is off once %s.%s is replaced, and on again when put back', async (holder, name) => {
    const dom = engine(chromium);
    const { engineNodeCheck } = await load();
    const proto = dom.protos[holder];
    const before = Object.getOwnPropertyDescriptor(proto, name) as PropertyDescriptor;
    Object.defineProperty(proto, name, { value: () => undefined, configurable: true });
    expect(engineNodeCheck()).toBeUndefined();
    Object.defineProperty(proto, name, before);
    expect(engineNodeCheck()).toBeDefined();
  });

  it('is off once Function.prototype.call is replaced', async () => {
    engine(chromium);
    const { engineNodeCheck } = await load();
    const call = Function.prototype.call;
    Function.prototype.call = () => undefined;
    let during: unknown;
    try {
      during = engineNodeCheck();
    } finally {
      Function.prototype.call = call;
    }
    expect(during).toBeUndefined();
  });

  it("gives one member alone, only where it is the engine's own when the script loads", async () => {
    const dom = engine(webkit);
    const first = await load();
    expect(first.own('Element', 'querySelector')).toBe(dom.querySelector);
    expect(first.own('Element', 'nothing')).toBeUndefined();
    expect(first.own('Nothing', 'matches')).toBeUndefined();
  });

  it('gives no member where toString calls every function native', async () => {
    engine(chromium, { all: true });
    const { own } = await load();
    Function.prototype.toString = toStringOfEngine;
    expect(own('Element', 'querySelector')).toBeUndefined();
  });

  it('takes a stand-in check from a test, and gives its own back', async () => {
    const { engineNodeCheck, useEngineNodeCheck } = await load();
    const stand = () => true;
    useEngineNodeCheck(stand);
    expect(engineNodeCheck()).toBe(stand);
    useEngineNodeCheck(undefined);
    expect(engineNodeCheck()).toBeUndefined();
  });
});

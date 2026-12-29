import { afterEach, describe, expect, it, vi } from 'vitest';

// #907: the DOM reads the masked rects depend on are the ones the platform had when the script loaded. The pins are
// taken at module evaluation, so each test builds its platform first and then imports the module.
const load = async (platform: Record<string, unknown>) => {
  vi.resetModules();
  for (const [name, value] of Object.entries(platform)) {
    vi.stubGlobal(name, value);
  }
  return import('./dom-reads');
};

afterEach(() => vi.unstubAllGlobals());

/** A platform class whose members answer only for its own instances, as a browser's do. */
const platformClass = (members: {
  getters?: Record<string, string>;
  methods?: Record<string, (self: Record<string, unknown>, arg: unknown) => unknown>;
}) => {
  const own = new WeakSet<object>();
  class Platform {
    constructor(fields: Record<string, unknown> = {}) {
      Object.assign(this, fields);
      own.add(this);
    }
  }
  const brand = (self: object): Record<string, unknown> => {
    if (!own.has(self)) throw new TypeError('Illegal invocation');
    return self as Record<string, unknown>;
  };
  for (const [name, field] of Object.entries(members.getters ?? {})) {
    Object.defineProperty(Platform.prototype, name, {
      configurable: true,
      get() {
        return brand(this)[field];
      },
    });
  }
  for (const [name, method] of Object.entries(members.methods ?? {})) {
    Object.defineProperty(Platform.prototype, name, {
      configurable: true,
      writable: true,
      value(arg: unknown) {
        return method(brand(this), arg);
      },
    });
  }
  return Platform as unknown as new (
    fields?: Record<string, unknown>,
  ) => Record<string, unknown>;
};

const queryable = () =>
  platformClass({ methods: { querySelectorAll: (self, s) => [`${self.kind}:${s}`] } });

describe('dom reads', () => {
  it('queries a document, a shadow root and an element with the platform method, whatever they hold now', async () => {
    const Document = queryable();
    const DocumentFragment = queryable();
    const Element = queryable();
    const reads = await load({ Document, DocumentFragment, Element });
    for (const [Kind, kind] of [
      [Document, 'd'],
      [DocumentFragment, 'f'],
      [Element, 'e'],
    ] as const) {
      const root = new Kind({ kind });
      // a named element, or a script: an own member over the platform's
      Object.defineProperty(root, 'querySelectorAll', { value: () => [] });
      expect(reads.queryAll(root, 'input')).toEqual([`${kind}:input`]);
    }
  });

  it('reads a list by the platform length, and an object the platform refuses by its own members', async () => {
    const NodeList = platformClass({ getters: { length: 'size' } });
    const reads = await load({ NodeList });
    const list = new NodeList({ size: 2, 0: 'a', 1: 'b' });
    Object.defineProperty(list, 'length', { value: 0 });
    expect(reads.queryAll({ querySelectorAll: () => list }, 'x')).toEqual(['a', 'b']);
    expect(reads.queryAll({ querySelectorAll: () => ['c'] }, 'x')).toEqual(['c']);
  });

  it('matches, finds one and reads a node type as the platform had them', async () => {
    const Node = platformClass({ getters: { nodeType: 'kind' } });
    const finding = () =>
      platformClass({ methods: { querySelector: (self, s) => `${self.tag} ${s}` } });
    const Document = finding();
    const DocumentFragment = finding();
    const Element = platformClass({
      methods: {
        matches: (self, s) => self.tag === s,
        querySelector: (self, s) => `${self.tag} ${s}`,
      },
    });
    const reads = await load({ Node, Document, DocumentFragment, Element });
    for (const Kind of [Document, DocumentFragment]) {
      const root = new Kind({ tag: 'root' });
      Object.defineProperty(root, 'querySelector', { value: () => null });
      expect(reads.queryOne(root, 'b')).toBe('root b');
    }
    const node = new Node({ kind: 1 });
    Object.defineProperty(node, 'nodeType', { value: 3 });
    expect(reads.nodeType(node)).toBe(1);
    const element = new Element({ tag: 'input' });
    // a named element, or a script: an own member over the platform's
    Object.defineProperty(element, 'matches', { value: () => false });
    Object.defineProperty(element, 'querySelector', { value: () => null });
    expect(reads.matches(element, 'input')).toBe(true);
    expect(reads.queryOne(element, 'b')).toBe('input b');
  });

  it('keeps answering for each kind of root in turn', async () => {
    const Document = queryable();
    const DocumentFragment = queryable();
    const reads = await load({ Document, DocumentFragment });
    const document = new Document({ kind: 'd' });
    const shadow = new DocumentFragment({ kind: 'f' });
    for (const root of [document, shadow, shadow, document, shadow]) {
      expect(reads.queryAll(root, 'a')).toEqual([`${root.kind}:a`]);
    }
  });

  it('reads a rect and its edges through the platform', async () => {
    const DOMRectReadOnly = platformClass({
      getters: { top: 't', left: 'l', bottom: 'b', right: 'r' },
    });
    const Element = platformClass({ methods: { getBoundingClientRect: (self) => self.box } });
    const reads = await load({ DOMRectReadOnly, Element });
    const box = new DOMRectReadOnly({ t: 1, l: 2, b: 3, r: 4 });
    for (const edge of ['top', 'left', 'bottom', 'right']) {
      Object.defineProperty(box, edge, { value: 0 });
    }
    const element = new Element({ box });
    Object.defineProperty(element, 'getBoundingClientRect', { value: () => ({ top: 9 }) });
    expect(reads.rectOf(element)).toEqual({ top: 1, left: 2, bottom: 3, right: 4 });
    const plain = { getBoundingClientRect: () => ({ top: 5, left: 6, bottom: 7, right: 8 }) };
    expect(reads.rectOf(plain)).toEqual({ top: 5, left: 6, bottom: 7, right: 8 });
  });

  it('keeps Map and Set as they were when the script loaded', async () => {
    const reads = await load({});
    const [NativeMap, NativeSet] = [Map, Set];
    vi.stubGlobal('Map', class {});
    vi.stubGlobal('Set', class {});
    expect(new reads.MapCtor()).toBeInstanceOf(NativeMap);
    expect(new reads.SetCtor()).toBeInstanceOf(NativeSet);
  });

  it('takes a global only as a getter: a data property under that name is the page’s own variable', async () => {
    const reads = await load({ parent: () => 'the page function' });
    const own = { parent: 'its parent' };
    expect(reads.windowParent(own)).toBe('its parent');
  });

  it('reads head, body and the root element past an element named after them', async () => {
    const Document = platformClass({ getters: { head: 'h', body: 'b', documentElement: 'd' } });
    const reads = await load({ Document });
    const document = new Document({ h: 'the head', b: 'the body', d: 'the root' });
    for (const key of ['head', 'body', 'documentElement']) {
      Object.defineProperty(document, key, { value: 'a frame window' });
    }
    expect([reads.head(document), reads.body(document), reads.documentElement(document)]).toEqual([
      'the head',
      'the body',
      'the root',
    ]);
  });

  it('reads the scroll offset from the getter the window had at load', async () => {
    const own = new WeakSet<object>();
    for (const [name, value] of [
      ['scrollX', 30],
      ['scrollY', 40],
    ] as const) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          if (this !== globalThis && !own.has(this)) throw new TypeError('Illegal invocation');
          return value;
        },
      });
    }
    try {
      const reads = await load({});
      // what `var scrollX = 0` or an assignment does to a replaceable attribute
      Object.defineProperty(globalThis, 'scrollX', { configurable: true, value: 0 });
      Object.defineProperty(globalThis, 'scrollY', { configurable: true, value: 0 });
      expect([reads.scrollX(globalThis), reads.scrollY(globalThis)]).toEqual([30, 40]);
      expect([reads.scrollX({ scrollX: 1 }), reads.scrollY({ scrollY: 2 })]).toEqual([1, 2]);
    } finally {
      delete (globalThis as { scrollX?: unknown }).scrollX;
      delete (globalThis as { scrollY?: unknown }).scrollY;
    }
  });

  it('reads an iframe’s window and document through the platform, and another frame element’s by its own', async () => {
    const HTMLIFrameElement = platformClass({
      getters: { contentWindow: 'w', contentDocument: 'd' },
    });
    const reads = await load({ HTMLIFrameElement });
    const element = new HTMLIFrameElement({ w: 'window', d: 'document' });
    Object.defineProperty(element, 'contentWindow', { value: null });
    Object.defineProperty(element, 'contentDocument', { value: null });
    expect([reads.frameWindow(element), reads.frameDocument(element)]).toEqual([
      'window',
      'document',
    ]);
    expect(reads.frameWindow({ contentWindow: 'plain' })).toBe('plain');
    expect(reads.frameDocument({ contentDocument: 'own' })).toBe('own');
  });

  it('reads connectedness, membership and a weak reference as the platform had them', async () => {
    const Node = platformClass({ getters: { isConnected: 'on' } });
    const Weak = platformClass({ methods: { deref: (self) => self.target } });
    const reads = await load({ Node, WeakRef: Weak });
    const node = new Node({ on: true });
    Object.defineProperty(node, 'isConnected', { value: false });
    expect(reads.isConnected(node)).toBe(true);
    const ref = new Weak({ target: 'root' });
    Object.defineProperty(ref, 'deref', { value: () => undefined });
    expect(reads.deref(ref)).toBe('root');
    const setHas = Set.prototype.has;
    const mapHas = Map.prototype.has;
    const each = Map.prototype.forEach;
    const set = new Set([1]);
    const map = new Map([[1, 'a']]);
    try {
      Set.prototype.has = () => true;
      Map.prototype.has = () => false;
      Map.prototype.forEach = () => {};
      expect([reads.setHas(set, 1), reads.setHas(set, 2)]).toEqual([true, false]);
      expect([reads.mapHas(map, 1), reads.mapHas(map, 2)]).toEqual([true, false]);
      const seen: unknown[] = [];
      reads.mapEach(map, (value, key) => seen.push(key, value));
      expect(seen).toEqual([1, 'a']);
    } finally {
      Set.prototype.has = setHas;
      Map.prototype.has = mapHas;
      Map.prototype.forEach = each;
    }
  });

  it('runs a map callback once and lets what it throws out', async () => {
    const reads = await load({});
    let calls = 0;
    expect(() =>
      reads.mapEach(new Map([[1, 'a']]), () => {
        calls += 1;
        throw new TypeError('from the callback');
      }),
    ).toThrow('from the callback');
    expect(calls).toBe(1);
  });

  it('makes an event by the document method, and by the constructor where there is none', async () => {
    const made: unknown[] = [];
    const Document = platformClass({
      methods: {
        createEvent: (_self, kind) => ({
          kind,
          initEvent: (...args: unknown[]) => made.push(args),
        }),
      },
    });
    const reads = await load({ Document });
    const document = new Document();
    Object.defineProperty(document, 'createEvent', { value: () => null }); // a named element
    expect(reads.newEvent(document, 'ping')).toMatchObject({ kind: 'Event' });
    expect(made).toEqual([['ping', false, false]]);
    expect(reads.newEvent({}, 'pong')).toMatchObject({ type: 'pong' });
  });

  it('loads where the platform has none of these', async () => {
    const reads = await load({
      Document: undefined,
      DocumentFragment: undefined,
      Element: undefined,
      NodeList: undefined,
      DOMRectReadOnly: undefined,
      Node: undefined,
      WeakRef: undefined,
    });
    expect(reads.queryAll({ querySelectorAll: () => ['a'] }, 'x')).toEqual(['a']);
    expect(reads.isConnected({ isConnected: false })).toBe(false);
  });
});

describe('framelessLoad (#987)', () => {
  it('answers no for an event whose target cannot be read', async () => {
    const reads = await load({});
    const hostile = {
      get target(): never {
        throw new Error('hostile');
      },
    };
    expect(reads.framelessLoad(hostile)).toBe(false);
    expect(reads.framelessLoad(undefined)).toBe(false);
  });

  it('answers yes only for a listed name in the HTML namespace', async () => {
    const reads = await load({});
    const xhtml = 'http://www.w3.org/1999/xhtml';
    const of = (localName: string, namespaceURI = xhtml) =>
      reads.framelessLoad({ target: { localName, namespaceURI } });
    expect(['img', 'script', 'link', 'style', 'input'].map((n) => of(n))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['iframe', 'frame', 'object', 'embed', 'body', 'video'].some((n) => of(n))).toBe(false);
    expect(of('img', 'http://www.w3.org/2000/svg')).toBe(false);
  });
});

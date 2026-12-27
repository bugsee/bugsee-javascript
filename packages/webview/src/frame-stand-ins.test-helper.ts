// The DOM tests stand members in as own properties (jsdom gives some frames no window, and a test counts or breaks a
// scan). The source reads them through what the platform had at load (#907), which looks past an own property: this
// makes the "platform" member honour the stand-in. It runs before any source module is imported.
const realm = globalThis as unknown as Record<string, { prototype: object } | undefined>;

/** Makes a platform member defer to an own property of the object it is read from. */
const honourOwn = (name: string, key: string): void => {
  const proto = realm[name]?.prototype;
  const native = proto && Object.getOwnPropertyDescriptor(proto, key);
  if (!proto || !native) {
    return;
  }
  // an object of another kind is refused, as a browser refuses it (jsdom's frame getters answer for any element)
  const own = (self: object) => {
    if (!Object.prototype.isPrototypeOf.call(proto, self)) {
      throw new TypeError('Illegal invocation');
    }
    return Object.getOwnPropertyDescriptor(self, key);
  };
  if (native.get) {
    const get = native.get;
    Object.defineProperty(proto, key, {
      ...native,
      get(this: object) {
        const mine = own(this);
        if (mine === undefined) {
          return get.call(this);
        }
        return mine.get ? mine.get.call(this) : mine.value;
      },
    });
    return;
  }
  const method = native.value as (...args: unknown[]) => unknown;
  // a test that saves the member and puts it back leaves it as an own property, calling back into this: the second
  // entry for the same object is the platform's
  const entered = new WeakSet<object>();
  const standIn = function (this: object, ...args: unknown[]) {
    const mine = own(this)?.value as typeof method | undefined;
    if (mine === undefined || entered.has(this)) {
      return method.apply(this, args);
    }
    entered.add(this);
    try {
      return mine.apply(this, args);
    } finally {
      entered.delete(this);
    }
  };
  Object.defineProperty(proto, key, { ...native, value: standIn });
};

for (const name of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
  honourOwn(name, 'contentWindow');
  honourOwn(name, 'contentDocument');
}
// ... and tests count or break a scan by replacing one document's (or root's) own `querySelectorAll`
for (const name of ['Document', 'DocumentFragment', 'Element']) {
  honourOwn(name, 'querySelectorAll');
}
// ... and pass a window-shaped object whose scroll offset reads as a test wants: jsdom's own getter answers for any
// object, a browser's only for a window
for (const key of ['scrollX', 'scrollY']) {
  const native = Object.getOwnPropertyDescriptor(globalThis, key);
  const get = native?.get;
  if (native?.configurable && get) {
    Object.defineProperty(globalThis, key, {
      ...native,
      get(this: unknown) {
        if (
          this !== undefined &&
          this !== globalThis &&
          this !== (globalThis as { window?: unknown }).window
        ) {
          throw new TypeError('Illegal invocation');
        }
        return get.call(this);
      },
    });
  }
}
// ... and give an element (or a box) its own `getBoundingClientRect`
honourOwn('Element', 'getBoundingClientRect');

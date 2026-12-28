// A script of its own, run in the page BEFORE the one that holds `intrinsics` (an import would not do: the bundler orders a side-effect-free
// module first). Keeps the native built-ins, then replaces them as an old library would, so that the module takes its own definitions.
const hasOwn = Object.hasOwn;
const native = {
  from: Array.from,
  keys: Object.keys,
  values: Object.values,
  bind: Function.prototype.bind,
  startsWith: String.prototype.startsWith,
  hasOwn,
};

const forIn = (o: object): string[] => {
  const keys: string[] = [];
  for (const key in o) keys.push(key);
  return keys;
};

Array.from = (() => []) as unknown as typeof Array.from;
Object.keys = forIn;
Object.values = (o: object): unknown[] => forIn(o).map((k) => (o as Record<string, unknown>)[k]);
String.prototype.startsWith = () => false;
Function.prototype.bind = function (this: (...a: unknown[]) => unknown, receiver: unknown) {
  return (...args: unknown[]) => this.apply(receiver, args);
} as typeof Function.prototype.bind;
delete (Object as { hasOwn?: unknown }).hasOwn;

const restore = (): void => {
  Array.from = native.from;
  Object.keys = native.keys;
  Object.values = native.values;
  String.prototype.startsWith = native.startsWith;
  Function.prototype.bind = native.bind;
  Object.hasOwn = native.hasOwn;
};

export type Broken = { native: typeof native; restore: () => void };
(globalThis as unknown as { __broken: Broken }).__broken = { native, restore };

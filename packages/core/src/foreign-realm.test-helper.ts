// Evaluate source in a fresh realm (a `vm` context) WITHOUT importing `node:vm`: core is runtime-portable and carries no Node types.
type Vm = { runInNewContext(source: string): unknown };
const vm = (
  globalThis as unknown as { process: { getBuiltinModule(id: string): Vm } }
).process.getBuiltinModule('node:vm');

/** Evaluate `source` in another realm: an Error built there is not `instanceof` this realm's Error. */
export const runInNewContext = (source: string): unknown => vm.runInNewContext(source);

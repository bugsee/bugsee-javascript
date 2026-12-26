import { FunctionPrototypeBind, ReflectApply } from '@bugsee/util';

// `Function.prototype.bind` is page-patchable: a replaced `bind` would hand the sink's bound wrapper to the page, and with it every row (the top
// frame's rows carry the capture nonce) the wrapper is called with (#859). Pinned at load (`FunctionPrototypeBind`); native sinks are bound through it.

/** `method` bound to `receiver` (a host object needs its receiver), through the `bind` pinned at load. */
export const bindSink = (
  method: (raw: string) => void,
  receiver: object,
): ((raw: string) => void) =>
  ReflectApply(FunctionPrototypeBind, method, [receiver]) as (raw: string) => void;

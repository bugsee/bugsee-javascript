// A stand-in for Firefox's XPCOM `Exception` (what a chrome-privileged or legacy API throws, e.g. `NS_ERROR_NOT_INITIALIZED` from a
// third-party script): every field is a PROTOTYPE accessor (nothing own, so `JSON.stringify` gives `{}`), `Object.prototype.toString`
// answers `[object Exception]`, and it is NOT `instanceof Error` (nor `Error.isError`). `stack` is a string that is often empty, and
// the location lives in `filename` / `lineNumber` / `columnNumber` (lower-case `filename`, unlike an Error's `fileName`).

export interface FirefoxExceptionFields {
  name?: string;
  message?: string;
  result?: number;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: string;
}

const fields = new WeakMap<object, FirefoxExceptionFields>();
const read = (self: object): FirefoxExceptionFields => fields.get(self) as FirefoxExceptionFields;

/** The constructor, so `exception.constructor.name === 'Exception'` as in Firefox. */
export class Exception {
  constructor(init: FirefoxExceptionFields) {
    fields.set(this, init);
  }
  get name(): string {
    return read(this).name ?? '';
  }
  get message(): string {
    return read(this).message ?? '';
  }
  get result(): number {
    return read(this).result ?? 0;
  }
  get filename(): string {
    return read(this).filename ?? '';
  }
  get lineNumber(): number {
    return read(this).lineNumber ?? 0;
  }
  get columnNumber(): number {
    return read(this).columnNumber ?? 0;
  }
  get stack(): string {
    return read(this).stack ?? '';
  }
  get [Symbol.toStringTag](): string {
    return 'Exception';
  }
  toString(): string {
    // Firefox's own rendering names the location: never something a report should print verbatim.
    const f = read(this);
    return `[Exception... "${f.message ?? ''}"  nsresult: "0x${(f.result ?? 0).toString(16)} (${f.name ?? ''})"  location: "JS frame :: ${f.filename ?? ''} :: line ${f.lineNumber ?? 0}"  data: no]`;
  }
}

/** `NS_ERROR_NOT_INITIALIZED` thrown from a third-party script, the way Firefox shapes it. */
export const nsNotInitialized = (over: FirefoxExceptionFields = {}): Exception =>
  new Exception({
    name: 'NS_ERROR_NOT_INITIALIZED',
    message: 'Component not initialized',
    result: 0xc1f30001,
    filename: 'https://cdn.vendor.test/widget.js?v=93',
    lineNumber: 12,
    columnNumber: 7,
    stack: '',
    ...over,
  });

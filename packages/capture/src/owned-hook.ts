// A replaceable runtime hook (a global function, a prototype method) that an interceptor wraps while it is active.
//
// RELEASE restores only OUR wrapper. A page library that wrapped the same hook AFTER us holds our wrapper as its "original": writing
// the native function back would silently remove that library. So when the installed value is no longer our wrapper, the wrapper is
// left in place and kept (the interceptor turns it into an inert pass-through, see `InterceptorBase.inert`), and the next ATTACH
// re-adopts it instead of wrapping the page's wrapper a second time (which would capture every call twice).

export class OwnedHook<T> {
  readonly #get: () => T | undefined;
  readonly #set: (value: T) => void;
  readonly #usable: (value: T | undefined) => value is T;
  #original: T | undefined;
  #wrapper: T | undefined;

  constructor(
    get: () => T | undefined,
    set: (value: T) => void,
    usable: (value: T | undefined) => value is T,
  ) {
    this.#get = get;
    this.#set = set;
    this.#usable = usable;
  }

  /** What the hook was before we wrapped it (undefined when we hold no wrapper). */
  get original(): T | undefined {
    return this.#original;
  }

  /** The wrapper we installed and still hold (undefined when we hold none). */
  get wrapper(): T | undefined {
    return this.#wrapper;
  }

  /**
   * Install `wrap(original)`, or re-adopt the wrapper kept from a release that left it in place. Returns false when there is nothing
   * usable to wrap (the runtime lacks the hook). Re-adopting writes only when the page removed us AND restored the original.
   */
  attach(wrap: (original: T) => T): boolean {
    const current = this.#get();
    if (this.#wrapper !== undefined) {
      if (current === this.#original) {
        this.#set(this.#wrapper);
      }
      return true;
    }
    if (!this.#usable(current)) {
      return false;
    }
    this.#original = current;
    this.#wrapper = wrap(current);
    this.#set(this.#wrapper);
    return true;
  }

  /** Restore the original, but only when our wrapper is still the installed value; otherwise keep it in place and retained. */
  detach(): void {
    if (this.#wrapper === undefined) {
      return;
    }
    if (this.#get() === this.#wrapper) {
      this.#set(this.#original as T);
      this.#original = undefined;
      this.#wrapper = undefined;
    }
  }
}

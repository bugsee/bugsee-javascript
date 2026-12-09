// The base class a probe of an SDK constructor wrapper (`class extends original { constructor() { super(...) } }`) extends, for core's
// `markSdkWrapper`: its constructor calls the probe's thrower, so the stack holds the wrapper's `super(...)` frame at the very location
// a native constructor refusing the application's arguments (`new WebSocket('not a url')`) puts it.
export function throwingBase<T>(thrower: () => never): T {
  return class {
    constructor() {
      thrower();
    }
  } as unknown as T;
}

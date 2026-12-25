import { describe, expect, it } from 'vitest';
import { OwnedHook } from './owned-hook';

type Fn = (x: number) => number;

// A slot like `globalThis.fetch`: the hook under test and a page library both read and write it.
const slot = (initial: Fn | undefined) => {
  const box: { value: Fn | undefined } = { value: initial };
  return { box, get: () => box.value, set: (v: Fn) => (box.value = v) };
};
const isFn = (v: Fn | undefined): v is Fn => typeof v === 'function';

describe('OwnedHook', () => {
  const native: Fn = (x) => x;
  const wrapOf =
    (tag: string) =>
    (orig: Fn): Fn => {
      const w: Fn = (x) => orig(x) + 0 * tag.length;
      return w;
    };

  it('attach installs the wrapper over the original and reports it; detach restores the original', () => {
    const s = slot(native);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    expect(hook.attach(wrapOf('a'))).toBe(true);
    expect(s.box.value).not.toBe(native);
    expect(hook.original).toBe(native);
    hook.detach();
    expect(s.box.value).toBe(native);
    expect(hook.original).toBeUndefined();
  });

  it('attach reports false and installs nothing when there is nothing usable to wrap', () => {
    const s = slot(undefined);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    expect(hook.attach(wrapOf('a'))).toBe(false);
    expect(s.box.value).toBeUndefined();
    hook.detach(); // nothing attached: a no-op
    expect(s.box.value).toBeUndefined();
  });

  it('detach leaves a page wrapper that was installed over ours alone, and keeps ours for the next attach', () => {
    const s = slot(native);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    hook.attach(wrapOf('a'));
    const ours = s.box.value as Fn;
    const page: Fn = (x) => ours(x);
    s.box.value = page; // a page library wrapped over us
    hook.detach();
    expect(s.box.value).toBe(page); // not overwritten
    expect(hook.original).toBe(native); // still ours, retained
    let wraps = 0;
    expect(
      hook.attach((o) => {
        wraps++;
        return wrapOf('b')(o);
      }),
    ).toBe(true);
    expect(wraps).toBe(0); // re-adopted, not wrapped again
    expect(s.box.value).toBe(page);
  });

  it('a retained wrapper that the page removed again (the original is installed) is put back on attach', () => {
    const s = slot(native);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    hook.attach(wrapOf('a'));
    const ours = s.box.value as Fn;
    s.box.value = (x) => ours(x);
    hook.detach(); // retained under the page's wrapper
    s.box.value = native; // the page dropped everything, ours included
    expect(hook.attach(wrapOf('never'))).toBe(true);
    expect(s.box.value).toBe(ours);
  });

  it('a retained wrapper that is installed again (the page unwrapped itself) is just re-adopted', () => {
    const s = slot(native);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    hook.attach(wrapOf('a'));
    const ours = s.box.value as Fn;
    s.box.value = (x) => ours(x);
    hook.detach();
    s.box.value = ours;
    expect(hook.attach(wrapOf('never'))).toBe(true);
    expect(s.box.value).toBe(ours);
    hook.detach();
    expect(s.box.value).toBe(native); // now it is the installed value, so the release restores it
    expect(hook.original).toBeUndefined();
  });

  it('after a clean detach the next attach wraps afresh', () => {
    const s = slot(native);
    const hook = new OwnedHook<Fn>(s.get, s.set, isFn);
    hook.attach(wrapOf('a'));
    const first = s.box.value;
    hook.detach();
    hook.attach(wrapOf('a'));
    expect(s.box.value).not.toBe(first);
    expect(s.box.value).not.toBe(native);
  });

  it('detach with nothing attached writes nothing (an absent hook is not "still ours")', () => {
    const writes: Array<Fn | undefined> = [];
    const hook = new OwnedHook<Fn>(
      () => undefined,
      (v) => writes.push(v),
      isFn,
    );
    expect(hook.attach(wrapOf('a'))).toBe(false);
    hook.detach();
    expect(writes).toEqual([]);
  });
});

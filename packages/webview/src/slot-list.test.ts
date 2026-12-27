import { describe, expect, it } from 'vitest';
import { installArrayTraps } from './page-array-traps.test-helper';
import { createSlotList } from './slot-list';

const items = (list: ReturnType<typeof createSlotList<string>>): string => {
  let out = '';
  for (let i = 0; i < list.length; i += 1) out += `${list.get(i)},`;
  return out;
};
const filled = (...values: string[]) => {
  const list = createSlotList<string>();
  for (let i = 0; i < values.length; i += 1) list.push(values[i] as string);
  return list;
};

describe('createSlotList', () => {
  it('pushes in order and reads by index', () => {
    const list = filled('a', 'b', 'c');
    expect(list.length).toBe(3);
    expect(items(list)).toBe('a,b,c,');
  });

  it('removeAt returns the item and shifts the rest down (front, middle, last)', () => {
    const list = filled('a', 'b', 'c', 'd');
    expect(list.removeAt(0)).toBe('a');
    expect(list.removeAt(1)).toBe('c');
    expect(list.removeAt(1)).toBe('d');
    expect(items(list)).toBe('b,');
    expect(list.length).toBe(1);
    expect(list.get(1)).toBeUndefined(); // the vacated slots are cleared
    list.push('z');
    expect(items(list)).toBe('b,z,'); // a removed slot is reusable
  });

  it('retain keeps the accepted items in order and drops the rest, including everything or nothing', () => {
    const list = filled('a', 'bb', 'c', 'dd');
    list.retain((s) => s.length === 1);
    expect(items(list)).toBe('a,c,');
    list.retain(() => true);
    expect(items(list)).toBe('a,c,');
    list.retain((s) => s === 'a');
    expect(list.get(1)).toBeUndefined(); // dropped tail slots are cleared
    list.retain(() => false);
    expect(list.length).toBe(0);
    expect(list.get(0)).toBeUndefined();
    list.push('x');
    expect(items(list)).toBe('x,');
  });

  it('firstIndex finds the first match from `from`, else -1, and passes the index', () => {
    const list = filled('a', 'b', 'a', 'b');
    expect(list.firstIndex((s) => s === 'b')).toBe(1);
    expect(list.firstIndex((s) => s === 'b', 2)).toBe(3);
    expect(list.firstIndex((s) => s === 'q')).toBe(-1);
    expect(list.firstIndex((_s, i) => i === 2)).toBe(2);
  });

  it('is invisible to a page that patches Array.prototype (setters, species, methods, iterator)', () => {
    const traps = installArrayTraps((t) => t.includes('SECRET'), { objectPrototype: true });
    let out = '';
    try {
      const list = createSlotList<string>();
      for (let i = 0; i < 20; i += 1) list.push(`SECRET-${i}`);
      list.retain((s) => s !== 'SECRET-3');
      list.removeAt(0);
      list.firstIndex((s) => s === 'SECRET-9');
      for (let i = 0; i < list.length; i += 1) out += list.get(i);
    } finally {
      traps.restore();
    }
    expect(traps.leaks()).toBe(0);
    expect(out).toContain('SECRET-19');
  });

  it('control: the traps DO see a plain array (so the test above proves something)', () => {
    const traps = installArrayTraps((t) => t.includes('SECRET'));
    try {
      const plain: string[] = [];
      plain[plain.length] = 'SECRET-a';
      plain.push('SECRET-b');
      plain.filter(() => true);
      plain.splice(0, 1);
    } finally {
      traps.restore();
    }
    expect(traps.leaks()).toBeGreaterThanOrEqual(3);
  });
});

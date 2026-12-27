import { ObjectCreate } from '@bugsee/util';

// A list the page cannot reach (#859). The rows the bridge holds carry the capture nonce, so they must never sit in a real `Array`: the page owns
// `Array.prototype`, and a plain array leaks through every route it offers: an index setter on `Array.prototype` is called by a write past the
// end (`list[list.length] = row` walks the prototype chain), `push`/`splice`/`filter` can be replaced, `splice`/`filter` build their result through
// `constructor[Symbol.species]`, and `for...of` reads `Array.prototype[Symbol.iterator]`.
//
// This list keeps its items on a NULL-PROTOTYPE object keyed by integer: a read or write of a missing key has no prototype to walk, so there is
// no setter to call and no getter to hand a row to. Everything is a counted loop over indices; nothing here creates an array, calls a method of
// a global prototype, or iterates. The object is a closure variable (no property of anything the page holds refers to it).

export interface SlotList<T> {
  readonly length: number;
  /** The item at `index` (callers stay inside `0..length-1`). */
  get(index: number): T;
  push(item: T): void;
  /** Remove and return the item at `index`; the items after it move down by one. */
  removeAt(index: number): T;
  /** Keep only the items `keep` accepts, in order. */
  retain(keep: (item: T) => boolean): void;
  /** The index of the first item `match` accepts at or after `from`, else -1. */
  firstIndex(match: (item: T, index: number) => boolean, from?: number): number;
}

export function createSlotList<T>(): SlotList<T> {
  const items = ObjectCreate(null) as Record<number, T>;
  let length = 0;
  return {
    get length(): number {
      return length;
    },
    get(index): T {
      return items[index] as T;
    },
    push(item): void {
      items[length] = item;
      length += 1;
    },
    removeAt(index): T {
      const removed = items[index] as T;
      for (let i = index; i < length - 1; i += 1) {
        items[i] = items[i + 1] as T;
      }
      delete items[length - 1];
      length -= 1;
      return removed;
    },
    retain(keep): void {
      let write = 0;
      for (let read = 0; read < length; read += 1) {
        const item = items[read] as T;
        if (keep(item)) {
          if (write !== read) {
            items[write] = item;
          }
          write += 1;
        }
      }
      for (let i = write; i < length; i += 1) {
        delete items[i];
      }
      length = write;
    },
    firstIndex(match, from = 0): number {
      for (let i = from; i < length; i += 1) {
        if (match(items[i] as T, i)) {
          return i;
        }
      }
      return -1;
    },
  };
}

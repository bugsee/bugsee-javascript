import {
  documentElement,
  lastElementChild,
  localName,
  previousElementSibling,
  readyState,
  SetCtor,
  setHas,
  shadowRootOf,
} from './dom-reads';
import type { ShadowTracker } from './shadow-roots';

// Declarative shadow roots on a page that is still parsing (#920). `<template shadowrootmode>` attaches a root with no
// mutation and no `attachShadow` call, so a host already handled as an added node gains one unseen. It can only attach
// to an element the parser still has open: from the root element down through last element children (a found root's
// included). Every element seen on that path is looked at again until the document is parsed; all of them, not just the
// latest path, since a script appending after an open host takes it off the path. The one script that runs between the
// parser's insert and the mutation batch is a custom element's reaction, so added custom elements are remembered too.
//
// A CLOSED declarative root answers `null` for ever: nothing can find it.

/** How often the open path is looked at, for a server that stalls: the longest a field in such a root stays bare. */
export const PARSE_MS = 100;

export interface ParserRoots {
  /** A node a mutation batch added: a custom element is remembered, on the path or not. */
  added(node: unknown): void;
  /** Look now (after a mutation batch). True when a root was handed to the tracker. */
  check(): boolean;
  stop(): void;
}

/** Watches until `document` is parsed; `undefined` when it already is. */
export function watchParserRoots(opts: {
  document: {
    addEventListener(type: string, listener: () => void, options?: unknown): void;
    removeEventListener(type: string, listener: () => void, options?: unknown): void;
  };
  shadow: Pick<ShadowTracker, 'discover'>;
  /** A tick (no mutation behind it) found a root. */
  onFound: () => void;
  /** The document is parsed: the caller sweeps it whole, once. */
  onParsed: () => void;
  onError: (error: unknown) => void;
}): ParserRoots | undefined {
  const { document, shadow, onFound, onParsed, onError } = opts;
  if (readyState(document) !== 'loading') {
    return undefined;
  }
  const seen = new SetCtor<object>();
  /** Seen on the path, with no root found yet. */
  const waiting: object[] = [];

  const note = (element: object): void => {
    if (!setHas(seen, element)) {
      seen.add(element);
      waiting[waiting.length] = element;
    }
  };

  const walk = (): void => {
    const path: unknown[] = [documentElement(document)];
    const descend = (parent: unknown): void => {
      const last = lastElementChild(parent);
      if (!last) {
        return;
      }
      path[path.length] = last;
      // what the parser fosters out of an open table is put BEFORE the table
      const fostered = localName(last) === 'table' ? previousElementSibling(last) : null;
      if (fostered) {
        path[path.length] = fostered;
      }
    };
    for (let i = 0; i < path.length; i += 1) {
      const element = path[i] as object | null | undefined;
      if (!element) {
        continue;
      }
      note(element);
      descend(element);
      const root = shadowRootOf(element);
      if (root) {
        descend(root);
      }
    }
  };

  const check = (): boolean => {
    walk();
    let found = false;
    for (let i = waiting.length - 1; i >= 0; i -= 1) {
      const element = waiting[i] as object;
      if (shadowRootOf(element)) {
        waiting[i] = waiting[waiting.length - 1] as object;
        waiting.length -= 1;
        shadow.discover(element);
        found = true;
      }
    }
    return found;
  };

  let done = false;
  const stop = (): void => {
    done = true;
    clearInterval(timer);
    document.removeEventListener('DOMContentLoaded', parsed, true);
    waiting.length = 0;
    seen.clear();
  };
  const parsed = (): void => {
    if (done) {
      return;
    }
    stop();
    try {
      onParsed();
    } catch (error) {
      onError(error);
    }
  };
  const timer = setInterval(() => {
    try {
      if (readyState(document) !== 'loading') {
        parsed(); // the page kept the event to itself
      } else if (check()) {
        onFound();
      }
    } catch (error) {
      onError(error);
    }
  }, PARSE_MS);
  (timer as { unref?: () => void }).unref?.();
  document.addEventListener('DOMContentLoaded', parsed, true);

  return {
    added: (node: unknown): void => {
      const name = done ? undefined : (localName(node) as string | undefined);
      if (name !== undefined && name.indexOf('-') !== -1) {
        note(node as object);
      }
    },
    check: (): boolean => !done && check(),
    stop,
  };
}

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
// included). A script appending after an open element takes it off that path for good, so every element ever seen on it
// is remembered until the document is parsed, and looked at and followed down again each time. The one script that runs between the
// parser's insert and the mutation batch is a custom element's reaction, so added custom elements are remembered too.
//
// A CLOSED declarative root answers `null` for ever: nothing can find it.

/** How often the open path is looked at, for a server that stalls: how long a field in such a root stays bare. */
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
  /** Every element seen on the path, each looked at again (and followed down) at every look. */
  const path: unknown[] = [];
  /** Added custom elements: looked at for a root only, so a page of them is not walked over and over. */
  const customs: unknown[] = [];
  const onPath = new SetCtor<unknown>();
  const custom = new SetCtor<unknown>();
  const handedOver = new SetCtor<unknown>();

  const follow = (element: unknown): void => {
    if (element && !setHas(onPath, element)) {
      onPath.add(element);
      path[path.length] = element;
    }
  };
  const descend = (parent: unknown): void => {
    const last = lastElementChild(parent);
    if (!last) {
      return;
    }
    follow(last);
    // what the parser fosters out of an open table is put BEFORE the table
    if (localName(last) === 'table') {
      follow(previousElementSibling(last));
    }
  };
  let found = false;
  /** Hands the tracker `element`'s root, the first time it has one. */
  const look = (element: unknown): unknown => {
    const root = shadowRootOf(element);
    if (root && !setHas(handedOver, element)) {
      handedOver.add(element);
      shadow.discover(element);
      found = true;
    }
    return root;
  };

  const check = (): boolean => {
    found = false;
    follow(documentElement(document));
    // (the list grows as it is walked: what a step finds is looked at in the same pass)
    for (let i = 0; i < path.length; i += 1) {
      const root = look(path[i]);
      descend(path[i]);
      if (root) {
        descend(root);
      }
    }
    for (let i = 0; i < customs.length; i += 1) {
      look(customs[i]);
    }
    return found;
  };

  let done = false;
  const stop = (): void => {
    done = true;
    path.length = 0;
    customs.length = 0;
    onPath.clear();
    custom.clear();
    handedOver.clear();
    try {
      clearInterval(timer); // the page's own function: one that throws must not get out, nor stop the rest
    } catch (error) {
      onError(error);
    }
    document.removeEventListener('DOMContentLoaded', parsed, true);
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
    if (done) {
      return; // one that could not be cleared
    }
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
      if (name !== undefined && name.indexOf('-') !== -1 && !setHas(custom, node)) {
        custom.add(node);
        customs[customs.length] = node;
      }
    },
    check: (): boolean => !done && check(),
    stop,
  };
}

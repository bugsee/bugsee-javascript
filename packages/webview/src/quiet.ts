import { isConnected, matches, nodeType, queryOne } from './dom-reads';

// A page on which nothing is known (no field, no marked element, no frame) pays no query for a change that brings none of
// them. Every selector here reads the element's own tag and attributes, so whatever starts to match one of them is either
// added or has had an attribute changed: the mutation records name it.

/** What could ever be collected or placed: an input can turn secret, the rest is masked or holds a frame. */
export const CANDIDATE_SELECTOR = 'input, .bugsee-hide, iframe, frame, object, embed';
/** In a tree the collection has just read and found nothing in, only a frame is left to know of. */
const FRAME_ELEMENTS = 'iframe, frame, object, embed';

/** Is this node an element that could be one of them? What cannot be read could be. */
export const mayHold = (node: unknown): boolean => {
  try {
    // 1 = `Node.ELEMENT_NODE`
    return nodeType(node) === 1 && matches(node, CANDIDATE_SELECTOR) !== false;
  } catch {
    return true;
  }
};

/** Did an attribute change on an element that could be one of them now? */
export const retouched = (records: ArrayLike<{ type?: string; target?: unknown }>): boolean => {
  for (let r = 0; r < records.length; r += 1) {
    const record = records[r] as { type?: string; target?: unknown };
    if (record.type === 'attributes' && mayHold(record.target)) {
      return true;
    }
  }
  return false;
};

/** Is one of these in the page? A field not in the page arrives there as an added node. What cannot be read is. */
export const anyShown = (nodes: readonly unknown[]): boolean => {
  for (let n = 0; n < nodes.length; n += 1) {
    try {
      if (isConnected(nodes[n]) !== false) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
};

/**
 * Is there nothing to know of in `document` and `roots`, given that a collection has just found nothing? A root whose host
 * is not in the page was not collected, so any candidate in it counts: a latched field there matches no selector for a
 * secret any more.
 */
export const nothingIn = (
  document: unknown,
  roots: { all(): readonly unknown[]; roots(): readonly unknown[] },
): boolean => {
  const none = (tree: unknown, selector: string): boolean => queryOne(tree, selector) === null;
  if (!none(document, FRAME_ELEMENTS)) {
    return false;
  }
  const collected = roots.roots();
  const tracked = roots.all();
  // by index: a page may replace how an array is searched or iterated (#907). Both lists keep the same order.
  let next = 0;
  for (let r = 0; r < tracked.length; r += 1) {
    const root = tracked[r];
    const read = root === collected[next];
    if (read) {
      next += 1;
    }
    if (!none(root, read ? FRAME_ELEMENTS : CANDIDATE_SELECTOR)) {
      return false;
    }
  }
  return true;
};

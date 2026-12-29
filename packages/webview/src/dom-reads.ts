import { ObjectGetOwnPropertyDescriptor, ReflectApply } from '@bugsee/util';

// The DOM reads the masked rects depend on (#907). Page script, a polyfill, or with no script at all a named element
// (`<form name="querySelectorAll">`) can change what these answer NOW without making them throw, and the mask then
// lands nowhere or leaves a field out. So each is the member the platform had when this script loaded, which also
// reads past an own property of the object. Only what fails SILENTLY is pinned: the rest throws, and a collection that
// throws masks the whole frame.

// biome-ignore lint/suspicious/noExplicitAny: a member of whatever platform object is passed in
type Read = (target: any, arg?: unknown) => any;

const realm = globalThis as unknown as Record<string, unknown>;

/** `key` of the first of `holders` that accepts the target; of an object none accepts (no platform object), its own. */
const pin = (key: string, ...holders: string[]): Read => {
  const found: unknown[] = [];
  for (let i = 0; i < holders.length; i += 1) {
    const name = holders[i] as string;
    const holder = name ? (realm[name] as { prototype?: object } | undefined)?.prototype : realm;
    const d = holder && ObjectGetOwnPropertyDescriptor(holder, key);
    // a global is taken only as a getter: a data property under its name is the page's own variable
    if (d && (d.get || name)) {
      found[found.length] = d.get ?? d.value;
    }
  }
  return (target, arg) => {
    for (let i = 0; i < found.length; i += 1) {
      const member = found[i] as () => unknown;
      try {
        const answer = ReflectApply(member, target, [arg]);
        // to the front: a throw per shadow root, to find its holder again, would cost more than the read
        found[i] = found[0];
        found[0] = member;
        return answer;
      } catch {
        // not this holder's object
      }
    }
    const live = target[key];
    return typeof live === 'function' ? ReflectApply(live, target, [arg]) : live;
  };
};

const createEvent = pin('createEvent', 'Document');
const box = pin('getBoundingClientRect', 'Element');
const query = pin('querySelectorAll', 'Document', 'DocumentFragment', 'Element');
const length = pin('length', 'NodeList');
export const matches = pin('matches', 'Element');
export const queryOne = pin('querySelector', 'Document', 'DocumentFragment', 'Element');
const RECT = 'DOMRectReadOnly';
const top = pin('top', RECT);
const left = pin('left', RECT);
const bottom = pin('bottom', RECT);
const right = pin('right', RECT);

/** Taken at load as well: a page's `class Map`, or `const { Set } = Immutable`, names them for every script's later `new`. */
export const MapCtor = Map;
export const SetCtor = Set;

/** `<iframe name="body">` and its like answer for the document's own members. */
export const head = pin('head', 'Document');
export const body = pin('body', 'Document');
export const documentElement = pin('documentElement', 'Document');
/** `var parent` is an ordinary page variable. */
export const windowParent = pin('parent', '');

export const scrollX = pin('scrollX', '');
export const scrollY = pin('scrollY', '');
/** (A `<frame>` or `<object>`, which the iframe getter refuses, is read by its own members.) */
const IFRAME = 'HTMLIFrameElement';
export const frameWindow = pin('contentWindow', IFRAME);
export const frameDocument = pin('contentDocument', IFRAME);
export const isConnected = pin('isConnected', 'Node');
export const nodeType = pin('nodeType', 'Node');
export const deref = pin('deref', 'WeakRef');
export const setHas = pin('has', 'Set');
export const readyState = pin('readyState', 'Document');
export const mapHas = pin('has', 'Map');
export const eventTarget = pin('target', 'Event');
export const localName = pin('localName', 'Element');
export const namespaceURI = pin('namespaceURI', 'Element');

/** An HTML element whose `load` cannot mean a new or changed frame document. A deny-list: anything else, or unreadable, is not one. */
export const framelessLoad = (event: unknown): boolean => {
  try {
    const target = eventTarget(event);
    const name = localName(target);
    return (
      (name === 'img' ||
        name === 'script' ||
        name === 'link' ||
        name === 'style' ||
        name === 'input') &&
      namespaceURI(target) === 'http://www.w3.org/1999/xhtml'
    );
  } catch {
    return false;
  }
};

/** Pinned on its own: a callback that throws must not be run again for another holder. */
const forEach = Map.prototype.forEach;
export const mapEach = <K, V>(map: Map<K, V>, fn: (value: V, key: K) => void): void => {
  ReflectApply(forEach, map, [fn]);
};

/** `querySelectorAll`, as a plain list to walk by index: nothing here reads an iterator or an array method. */
export const queryAll = <T = Element>(root: unknown, selector: string): T[] => {
  const list = query(root, selector);
  const n = length(list);
  const out: T[] = [];
  for (let i = 0; i < n; i += 1) {
    out[i] = list[i];
  }
  return out;
};

export const rectOf = (
  element: unknown,
): { top: number; left: number; bottom: number; right: number } => {
  const r = box(element);
  return { top: top(r), left: left(r), bottom: bottom(r), right: right(r) };
};

/** An event made by the document: a library that replaces `window.Event` (MooTools) leaves that alone. */
export const newEvent = (document: unknown, type: string): Event => {
  try {
    const event = createEvent(document, 'Event') as Event;
    event.initEvent(type, false, false);
    return event;
  } catch {
    return new Event(type); // a document with no `createEvent`
  }
};

import { parse } from 'acorn';

/**
 * A scan of a SHIPPED script for what the engine floor (`engine-floor.ts`) cannot take: syntax that does not parse there and builtins
 * the floor engines do not have. It reads the output of the build, not the sources, so a dependency's code counts, and what esbuild
 * did or did not lower is what is judged.
 *
 * Syntax is exact (a parse plus a walk) except a lookbehind or flag built at run time. Builtins are a LIST of the ones newer than the floor, each added when it is met: a
 * denylist cannot prove absence, so the floor realm of the shipped-boot e2e removes the same builtins and runs the script.
 */
export interface FloorFinding {
  kind: 'parse' | 'lookbehind' | 'regex-flag' | 'static-block' | 'builtin';
  detail: string;
  line: number;
}

/** Member / global names that exist only after Safari 15.0 or Chrome 91, with where they arrived. */
const BUILTINS_AFTER_FLOOR: Map<string, string> = new Map(
  Object.entries({
    at: 'Array/String/TypedArray.prototype.at: Chrome 92, Safari 15.4',
    hasOwn: 'Object.hasOwn: Chrome 93, Safari 15.4',
    findLast: 'Array.prototype.findLast: Chrome 97, Safari 15.4',
    findLastIndex: 'Array.prototype.findLastIndex: Chrome 97, Safari 15.4',
    toSorted: 'Array.prototype.toSorted: Chrome 110, Safari 16',
    toReversed: 'Array.prototype.toReversed: Chrome 110, Safari 16',
    toSpliced: 'Array.prototype.toSpliced: Chrome 110, Safari 16',
    structuredClone: 'structuredClone: Chrome 98, Safari 15.4',
    groupBy: 'Object/Map.groupBy: Chrome 117, Safari 17.4',
    withResolvers: 'Promise.withResolvers: Chrome 119, Safari 17.4',
    fromAsync: 'Array.fromAsync: Chrome 121, Safari 16.4',
    timeout: 'AbortSignal.timeout: Chrome 103, Safari 16',
    any: 'AbortSignal.any: Chrome 116, Safari 17.4',
    isWellFormed: 'String.prototype.isWellFormed: Chrome 111, Safari 16.4',
    toWellFormed: 'String.prototype.toWellFormed: Chrome 111, Safari 16.4',
    randomUUID: 'crypto.randomUUID: Chrome 92, Safari 15.4',
  }),
);

type Node = {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
};

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';

const LOOKBEHIND = /\(\?<[=!]/;

/** Whether `pattern` holds a lookbehind (an escaped `\(` does not start one). */
function hasLookbehind(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++;
      continue;
    }
    if (LOOKBEHIND.test(pattern.slice(i, i + 4))) return true;
  }
  return false;
}

/** Names too common as property names (`{ at: Date.now() }`, `{ timeout }`) to be a builtin use on their own: they count when CALLED, or on `AbortSignal`. */
const NEEDS_CALL_OR_ABORT_SIGNAL = new Set(['any', 'timeout', 'at']);
/** Names whose use is safe behind a probe of the same name (`c?.randomUUID ? c.randomUUID() : …`). */
const PROBE_GUARDABLE = new Set(['randomUUID']);

const memberName = (node: Node): string | undefined => {
  const property = node.property as Node & { name?: string; value?: unknown };
  if (node.computed === true)
    return typeof property.value === 'string' ? property.value : undefined;
  return property.name;
};

/** Whether `tree` reads a member called `name` (optional or not). */
function mentionsMember(tree: unknown, name: string): boolean {
  if (Array.isArray(tree)) return tree.some((child) => mentionsMember(child, name));
  if (!isNode(tree)) return false;
  if (tree.type === 'MemberExpression' && memberName(tree) === name) return true;
  return Object.keys(tree).some((key) => mentionsMember(tree[key], name));
}

/**
 * Whether the member read `name` at the end of `path` (the ancestors, outermost first, then the node) is a probe or sits behind one:
 * inside the test of an `if` / `?:` / the left of an `&&`, or in the branch such a test guards.
 */
function behindProbe(path: Node[], name: string): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    const ancestor = path[i] as Node;
    const child = path[i + 1];
    const conditional =
      ancestor.type === 'IfStatement' || ancestor.type === 'ConditionalExpression';
    const and = ancestor.type === 'LogicalExpression' && ancestor.operator === '&&';
    if (conditional && (child === ancestor.test || child === ancestor.consequent)) {
      if (child === ancestor.test || mentionsMember(ancestor.test, name)) return true;
    }
    if (and && (child === ancestor.left || mentionsMember(ancestor.left, name))) return true;
  }
  return false;
}

/** Whether `node` (the last of `path`'s ancestors' child) is called: `a.at(0)`, `a.at.call(b, 0)`, `(0, a.at)(0)`. */
function isCalled(path: Node[], node: Node): boolean {
  const parent = path[path.length - 1] as Node; // a member read always has an ancestor (the Program)
  if (parent.type === 'CallExpression') return parent.callee === node;
  if (parent.type === 'MemberExpression' && parent.object === node) {
    const via = memberName(parent);
    return via === 'call' || via === 'apply' || via === 'bind';
  }
  const grand = path[path.length - 2];
  const expressions = parent.expressions as Node[] | undefined;
  return (
    parent.type === 'SequenceExpression' &&
    expressions?.[expressions.length - 1] === node &&
    grand?.type === 'CallExpression' &&
    grand.callee === parent
  );
}

export function scanFloor(source: string): FloorFinding[] {
  const findings: FloorFinding[] = [];
  const lineAt = (offset: number): number => {
    let line = 1;
    for (let i = 0; i < offset; i++) if (source.charCodeAt(i) === 10) line++;
    return line;
  };
  let ast: Node;
  try {
    ast = parse(source, { ecmaVersion: 2022, sourceType: 'script' }) as unknown as Node;
  } catch (error) {
    const { message, loc } = error as SyntaxError & { loc: { line: number } };
    return [{ kind: 'parse', detail: message, line: loc.line }];
  }
  const add = (kind: FloorFinding['kind'], detail: string, node: Node): void => {
    findings.push({ kind, detail, line: lineAt(node.start) });
  };
  const builtin = (name: string, node: Node): void => {
    add('builtin', BUILTINS_AFTER_FLOOR.get(name) as string, node);
  };

  (function walk(node: unknown, path: Node[]): void {
    if (Array.isArray(node)) {
      for (const child of node) walk(child, path);
      return;
    }
    if (!isNode(node)) return;
    const parent = path[path.length - 1];
    const here = [...path, node];
    switch (node.type) {
      case 'Literal': {
        const regex = (node as unknown as { regex?: { pattern: string } }).regex;
        const text = regex?.pattern ?? node.value;
        if (typeof text === 'string' && hasLookbehind(text)) {
          add('lookbehind', JSON.stringify(text).slice(0, 80), node);
        }
        break;
      }
      case 'CallExpression':
      case 'NewExpression': {
        // `new RegExp(pattern, "v")`: esbuild keeps the `v` flag out of a literal for a floor target, but a constructor call is opaque to it.
        const callee = node.callee as Node & { name?: string };
        const args = node.arguments as Node[];
        const flags = args[1];
        if (callee.type === 'Identifier' && callee.name === 'RegExp' && flags?.type === 'Literal') {
          if (String(flags.value).includes('v'))
            add('regex-flag', `RegExp flags "${String(flags.value)}"`, node);
        }
        break;
      }
      case 'StaticBlock':
        add('static-block', 'class static block: Chrome 94, Safari 16.4', node);
        break;
      case 'MemberExpression': {
        const name = memberName(node);
        if (name === undefined || !BUILTINS_AFTER_FLOOR.has(name)) break;
        const object = node.object as Node & { name?: string };
        const isCall = isCalled(path, node);
        if (NEEDS_CALL_OR_ABORT_SIGNAL.has(name) && !isCall && object.name !== 'AbortSignal') break;
        // `Object.hasOwn ?? fallback`: the left of a `??` is a probe.
        if (
          name === 'hasOwn' &&
          parent?.type === 'LogicalExpression' &&
          parent.operator === '??' &&
          parent.left === node
        )
          break;
        if (PROBE_GUARDABLE.has(name) && behindProbe(here, name)) break;
        builtin(name, node);
        break;
      }
      case 'Property': {
        // `const { at, findLast } = array`: the destructured read of a builtin (`any` and `timeout` are too common as option names).
        const key = node.key as Node & { name?: string };
        if (
          parent?.type === 'ObjectPattern' &&
          node.computed !== true &&
          key.name !== undefined &&
          BUILTINS_AFTER_FLOOR.has(key.name) &&
          !NEEDS_CALL_OR_ABORT_SIGNAL.has(key.name)
        ) {
          builtin(key.name, node);
        }
        break;
      }
      case 'Identifier': {
        const reference =
          !(
            parent?.type === 'MemberExpression' &&
            parent.property === node &&
            parent.computed !== true
          ) && !(parent?.type === 'Property' && parent.key === node && parent.computed !== true);
        if (node.name === 'structuredClone' && reference) builtin('structuredClone', node);
        break;
      }
      default:
    }
    for (const key of Object.keys(node)) {
      // `{ a }`: the key and the value are one identifier, read once.
      if (key === 'key' && node.type === 'Property' && node.shorthand === true) continue;
      walk(node[key], here);
    }
  })(ast, []);
  return findings;
}

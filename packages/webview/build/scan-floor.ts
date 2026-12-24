import { parse } from 'acorn';

/**
 * A scan of a SHIPPED script for what the engine floor (`engine-floor.ts`) cannot take: syntax that does not parse there and builtins
 * the floor engines do not have. It reads the output of the build, not the sources, so a dependency's code counts, and what esbuild
 * did or did not lower is what is judged.
 *
 * Syntax is exact (a parse plus a walk). Builtins are a LIST of the ones newer than the floor, each added when it is met: a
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
    waitAsync: 'Atomics.waitAsync: Chrome 87, Safari: none',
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
    return [{ kind: 'parse', detail: (error as Error).message, line: 1 }];
  }
  const add = (kind: FloorFinding['kind'], detail: string, node: Node): void => {
    findings.push({ kind, detail, line: lineAt(node.start) });
  };
  /** `a ?? b` with `node` on the left, `c ? … : …` testing `x?.name`: the guarded forms that make a newer builtin safe. */
  const guarded = (node: Node, parent: Node | undefined, name: string): boolean => {
    if (parent === undefined) return false;
    if (name === 'hasOwn') {
      return (
        parent.type === 'LogicalExpression' && parent.operator === '??' && parent.left === node
      );
    }
    return false;
  };
  const optionalNames = new Set<string>();
  // First pass: the names read through `?.` (the test of a guarded call such as `c?.randomUUID ? c.randomUUID() : …`).
  (function collect(node: unknown): void {
    if (Array.isArray(node)) {
      for (const child of node) collect(child);
      return;
    }
    if (!isNode(node)) return;
    if (node.type === 'MemberExpression' && node.optional === true && isNode(node.property)) {
      const property = node.property as Node & { name?: string };
      if (property.name !== undefined) optionalNames.add(property.name);
    }
    for (const key of Object.keys(node)) collect(node[key]);
  })(ast);

  (function walk(node: unknown, parent: Node | undefined): void {
    if (Array.isArray(node)) {
      for (const child of node) walk(child, parent);
      return;
    }
    if (!isNode(node)) return;
    switch (node.type) {
      case 'Literal': {
        const regex = (node as unknown as { regex?: { pattern: string; flags: string } }).regex;
        if (regex !== undefined) {
          if (hasLookbehind(regex.pattern)) add('lookbehind', `/${regex.pattern}/`, node);
          for (const flag of regex.flags) {
            if (flag === 'd' || flag === 'v')
              add('regex-flag', `/${regex.pattern}/${regex.flags}`, node);
          }
        } else if (typeof node.value === 'string' && hasLookbehind(node.value)) {
          add('lookbehind', JSON.stringify(node.value).slice(0, 80), node);
        }
        break;
      }
      case 'StaticBlock':
        add('static-block', 'class static block: Chrome 94, Safari 16.4', node);
        break;
      case 'MemberExpression': {
        const property = node.property as Node & { name?: string };
        if (node.computed !== true && property.name !== undefined) {
          const note = BUILTINS_AFTER_FLOOR.get(property.name);
          const isCall = parent?.type === 'CallExpression' && parent.callee === node;
          // `.at`, `.any`, `.timeout` are common names: only a CALL (or, for hasOwn, any read) is a builtin use. A member read of
          // the other names is one too, but the two lists below keep the noise out.
          const named = property.name;
          const needsCall = named === 'at' || named === 'any' || named === 'timeout';
          if (
            note !== undefined &&
            (!needsCall || isCall) &&
            !guarded(node, parent, named) &&
            !(named === 'randomUUID' && optionalNames.has('randomUUID'))
          ) {
            add('builtin', note, node);
          }
        }
        break;
      }
      case 'Identifier': {
        if (node.name === 'structuredClone' && parent?.type !== 'MemberExpression') {
          add('builtin', BUILTINS_AFTER_FLOOR.get('structuredClone') as string, node);
        }
        break;
      }
      default:
    }
    for (const key of Object.keys(node)) walk(node[key], node);
  })(ast, undefined);
  return findings;
}

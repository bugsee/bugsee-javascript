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

/** Whether `pattern` holds a lookbehind (an escaped `\(` or a `(` inside a character class does not start one). */
function hasLookbehind(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
    } else if (inClass) {
      inClass = char !== ']';
    } else if (char === '[') {
      inClass = true;
    } else if (LOOKBEHIND.test(pattern.slice(i, i + 4))) {
      return true;
    }
  }
  return false;
}

/** Names too common as property names (`{ at: Date.now() }`, `{ timeout }`) to be a builtin use on their own: they count when CALLED, or on `AbortSignal`. */
const NEEDS_CALL_OR_ABORT_SIGNAL = new Set(['any', 'timeout', 'at']);
/** Names whose use is safe behind a probe of the same name (`c?.randomUUID ? c.randomUUID() : …`). */
const PROBE_GUARDABLE = new Set(['randomUUID']);

const stringOf = (node: Node): string | undefined => {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
  const quasis = node.quasis as Array<{ value: { cooked: string } }> | undefined;
  return node.type === 'TemplateLiteral' && quasis?.length === 1
    ? quasis[0]?.value.cooked
    : undefined;
};

/** The name a member read goes by: `a.b`, `a["b"]`, ``a[`b`]``; none for a computed variable or a private `#b`. */
const memberName = (node: Node): string | undefined => {
  const property = node.property as Node & { name?: string };
  if (node.computed === true) return stringOf(property);
  return property.type === 'Identifier' ? property.name : undefined;
};

/**
 * The member reads of `name` that a test takes as "the method exists": the bare read, a chain, a `&&` of them, `typeof a.b ===
 * "function"` / `!== "undefined"`. Anything else (a call, `!a.b`, `== null`, `in`) is not a positive probe, so it guards nothing.
 */
function probes(test: Node, name: string): Node[] {
  if (test.type === 'MemberExpression') return memberName(test) === name ? [test] : [];
  if (test.type === 'ChainExpression') return probes(test.expression as Node, name);
  if (test.type === 'LogicalExpression' && test.operator === '&&') {
    return [...probes(test.left as Node, name), ...probes(test.right as Node, name)];
  }
  if (test.type === 'BinaryExpression') {
    const left = test.left as Node;
    const right = stringOf(test.right as Node);
    const positive =
      ((test.operator === '===' || test.operator === '==') && right === 'function') ||
      ((test.operator === '!==' || test.operator === '!=') && right === 'undefined');
    if (positive && left.type === 'UnaryExpression' && left.operator === 'typeof') {
      return probes(left.argument as Node, name);
    }
  }
  return [];
}

/**
 * Whether the member read `member` (the last of `path`, ancestors first) is a positive probe in the test of an `if` / `?:` / the left
 * of an `&&`, or sits in the branch that probe guards, on the SAME object.
 */
function behindProbe(path: Node[], name: string, source: string): boolean {
  const member = path[path.length - 1] as Node;
  const objectText = (node: Node): string => {
    const object = node.object as Node;
    return source.slice(object.start, object.end);
  };
  for (let i = 0; i < path.length - 1; i++) {
    const ancestor = path[i] as Node;
    const child = path[i + 1];
    let test: Node | undefined;
    let guarded: unknown;
    if (ancestor.type === 'IfStatement' || ancestor.type === 'ConditionalExpression') {
      test = ancestor.test as Node;
      guarded = ancestor.consequent;
    } else if (ancestor.type === 'LogicalExpression' && ancestor.operator === '&&') {
      test = ancestor.left as Node;
      guarded = ancestor.right;
    }
    if (test === undefined) continue;
    const found = probes(test, name);
    if (found.includes(member)) return true; // the probe read itself
    if (child === guarded && found.some((probe) => objectText(probe) === objectText(member))) {
      return true;
    }
  }
  return false;
}

/** Whether `node` (the last of `path`'s ancestors' child) is called: `a.at(0)`, `a.at.call(b, 0)`, `(0, a.at)(0)`. */
function isCalled(path: Node[], node: Node): boolean {
  const parent = path[path.length - 1] as Node; // a member read always has an ancestor (the Program)
  if (parent.type === 'ChainExpression') return isCalled(path.slice(0, -1), parent); // `(a?.at)(0)`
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
      case 'TemplateElement': {
        // Both readings count: the raw text is what `String.raw` hands the engine (`\\(?<=a)` is an escaped backslash, then a lookbehind,
        // though it cooks to an escaped paren), the cooked text is what an untagged template does (`\u003c` is `<`). `cooked` is null
        // for an escape a plain string refuses (`\1`, `\x`) in a tagged template.
        const { cooked, raw } = node.value as { cooked: string | null; raw: string };
        const hit = hasLookbehind(raw)
          ? raw
          : cooked !== null && hasLookbehind(cooked)
            ? cooked
            : undefined;
        if (hit !== undefined) add('lookbehind', JSON.stringify(hit).slice(0, 80), node);
        break;
      }
      case 'CallExpression':
      case 'NewExpression': {
        // `new RegExp(pattern, "v")`: esbuild keeps the `v` flag out of a literal for a floor target, but a constructor call is opaque to it.
        const callee = node.callee as Node & { name?: string };
        const flags = (node.arguments as Node[])[1];
        const isRegExp =
          (callee.type === 'Identifier' && callee.name === 'RegExp') ||
          (callee.type === 'MemberExpression' && memberName(callee) === 'RegExp');
        const flagText = flags === undefined ? undefined : stringOf(flags);
        if (isRegExp && flagText?.includes('v'))
          add('regex-flag', `RegExp flags "${flagText}"`, node);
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
        if (PROBE_GUARDABLE.has(name) && behindProbe(here, name, source)) break;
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
        // A reference, not a declaration, a class member or a property name (`{ structuredClone }` in a pattern is read as a Property).
        const grand = path[path.length - 2];
        const isName =
          ((parent?.type === 'MemberExpression' ||
            parent?.type === 'MethodDefinition' ||
            parent?.type === 'PropertyDefinition' ||
            parent?.type === 'Property') &&
            (parent.property === node || parent.key === node) &&
            parent.computed !== true) ||
          ((parent?.type === 'FunctionDeclaration' || parent?.type === 'ClassDeclaration') &&
            parent.id === node) ||
          (parent?.type === 'Property' && grand?.type === 'ObjectPattern' && parent.value === node);
        if (node.name === 'structuredClone' && !isName) builtin('structuredClone', node);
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

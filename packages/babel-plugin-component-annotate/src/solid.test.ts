import { describe, expect, it } from 'vitest';
import { syntaxJsx, transformSync } from '../test/babel-under-test';
import componentAnnotatePlugin from './index';

// Issue #353: with the REAL `babel-preset-solid` (dom-expressions) in the pipeline, the plugin used to add
// nothing. dom-expressions replaces a ROOT JSX element on ITS enter, compiling the whole subtree into
// `template()` strings, so the per-element `JSXOpeningElement` visitor never saw the children (nor, once the
// root was replaced, the root itself). The plugin now annotates the whole JSX tree at the root's enter.
function solid(code: string, plugins: unknown[] = [componentAnnotatePlugin]): string {
  const out = transformSync(code, {
    filename: 'App.jsx',
    plugins: plugins as never,
    presets: ['babel-preset-solid'],
    configFile: false,
    babelrc: false,
  });
  return out?.code ?? '';
}

describe('with babel-preset-solid (real Solid transform)', () => {
  it('bakes the attribute into the compiled template of every host element', () => {
    const out = solid(
      'function App(){ return <div><button onClick={() => 1}>hi</button><span>x</span></div>; }',
    );
    expect(out).toContain(
      '<div data-bugsee-component=App><button data-bugsee-component=App>hi</button><span data-bugsee-component=App>x',
    );
  });

  it('attributes JSX inside a callback to the enclosing component, and nested components to themselves', () => {
    const out = solid(`
      function Item(){ return <li>i</li>; }
      function List(){ return <ul>{[1].map(() => <li>{1}</li>)}<Item /></ul>; }
    `);
    expect(out).toContain('<li data-bugsee-component=Item>');
    expect(out).toContain('<ul data-bugsee-component=List>');
    expect(out).toContain('<li data-bugsee-component=List>');
  });

  it('annotates a fragment root and a const arrow component', () => {
    const out = solid('const Card = () => <><h1>a</h1><p>b</p></>;');
    expect(out).toContain('<h1 data-bugsee-component=Card>');
    expect(out).toContain('<p data-bugsee-component=Card>');
  });

  it('leaves a component element and an outside-component element unannotated', () => {
    const out = solid('const x = <div />; function A(){ return <Widget><b /></Widget>; }');
    expect(out).not.toContain('data-bugsee-component=x');
    expect(out).toContain('<b data-bugsee-component=A>');
    expect(out).not.toMatch(/<Widget[^>]*data-bugsee/);
  });

  it('does not double-annotate an element that already carries the attribute', () => {
    const out = solid('function A(){ return <div data-bugsee-component="Manual"><i /></div>; }');
    expect(out.match(/data-bugsee-component/g)?.length).toBe(2);
    expect(out).toContain('data-bugsee-component=Manual');
  });
});

describe('components defined INSIDE a JSX tree keep their own name (React and Solid)', () => {
  const inner =
    'function Outer(){ return <div>{(() => { const Inner = () => <b/>; return <Inner/>; })()}<i/></div>; }';

  it('React: an inline component inside a JSX expression owns its own elements', () => {
    const out = transformSync(inner, {
      plugins: [syntaxJsx, componentAnnotatePlugin],
      configFile: false,
      babelrc: false,
    })?.code;
    expect(out).toContain('<b data-bugsee-component="Inner"');
    expect(out).toContain('<i data-bugsee-component="Outer"');
    expect(out).toContain('<div data-bugsee-component="Outer"');
  });

  it('Solid: the same, plus a named render-prop function (<For>{function Row(){…}}</For>)', () => {
    const out = solid(`${inner}
      function List(){ return <ul><For each={[1]}>{function Row(){ return <li/>; }}</For><hr/></ul>; }`);
    expect(out).toContain('<b data-bugsee-component=Inner>');
    expect(out).toContain('<i data-bugsee-component=Outer>');
    expect(out).toContain('<li data-bugsee-component=Row>');
    expect(out).toContain('<hr data-bugsee-component=List>');
  });
});

describe('stamping is linear in nesting depth', () => {
  it('runs ONE subtree traversal per JSX root, not one per nested element', () => {
    let rootTraversals = 0;
    const counter = () => ({
      name: 'count-traversals',
      visitor: {
        Program(path: { constructor: { prototype: { traverse: (...a: unknown[]) => unknown } } }) {
          const proto = Object.getPrototypeOf(path) as {
            traverse: (this: { node: { type: string } }, ...a: unknown[]) => unknown;
          };
          const original = proto.traverse;
          proto.traverse = function (this: { node: { type: string } }, ...a: unknown[]) {
            if (this.node.type === 'JSXElement') rootTraversals++;
            return original.apply(this, a);
          };
          // restored by the test's finally below
          (counter as unknown as { restore: () => void }).restore = () => {
            proto.traverse = original;
          };
        },
      },
    });
    const depth = 25;
    const jsx = `${'<div>'.repeat(depth)}x${'</div>'.repeat(depth)}`;
    try {
      const out = transformSync(`function A(){ return ${jsx}; }`, {
        plugins: [counter, syntaxJsx, componentAnnotatePlugin] as never,
        configFile: false,
        babelrc: false,
      })?.code;
      expect(out?.match(/data-bugsee-component="A"/g)?.length).toBe(depth);
    } finally {
      (counter as unknown as { restore?: () => void }).restore?.();
    }
    expect(rootTraversals).toBe(1);
  });
});

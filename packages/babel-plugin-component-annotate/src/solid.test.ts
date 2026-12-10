import { describe, expect, it } from 'vitest';
import { transformSync } from '../test/babel-under-test';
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

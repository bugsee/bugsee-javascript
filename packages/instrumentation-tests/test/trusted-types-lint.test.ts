// The Trusted Types lint rule (#522): `scripts/lint/no-trusted-types-sinks.grit`, a Biome GritQL plugin the root biome.json attaches
// (through an `overrides` entry) to the browser-reachable packages' product source. A rule nobody proves fires is worse than none,
// so this runs the REAL biome binary with the REAL override list of the repo's biome.json (the plugin path made absolute) over a
// scratch project, and asserts which snippets are flagged, which scopes are covered and that the documented escape hatch works.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BIOME = join(ROOT, 'node_modules', '.bin', 'biome');
const GRIT = join(ROOT, 'scripts', 'lint', 'no-trusted-types-sinks.grit');

interface Override {
  includes: string[];
  plugins?: string[];
}
const rootConfig = JSON.parse(readFileSync(join(ROOT, 'biome.json'), 'utf8')) as {
  overrides: Override[];
};
const ruleOverride = rootConfig.overrides.find((o) => o.plugins?.length);

const scratch = mkdtempSync(join(tmpdir(), 'bugsee-tt-lint-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

writeFileSync(
  join(scratch, 'biome.json'),
  JSON.stringify({
    linter: { rules: { recommended: false } },
    files: { ignoreUnknown: true },
    overrides: [{ ...ruleOverride, plugins: [GRIT] }],
  }),
);

/** The number of Trusted Types diagnostics biome reports for `source` placed at `file` (relative to the scratch project). */
function sinksIn(file: string, source: string): number {
  const path = join(scratch, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  const run = spawnSync(BIOME, ['lint', '--reporter=json', file], {
    cwd: scratch,
    encoding: 'utf8',
  });
  const json = run.stdout.slice(run.stdout.indexOf('{'), run.stdout.lastIndexOf('}') + 1);
  const report = JSON.parse(json) as { diagnostics: { category: string; message: string }[] };
  return report.diagnostics.filter(
    (d) => d.category === 'plugin' && d.message.startsWith('Trusted Types'),
  ).length;
}

const IN_SCOPE = 'packages/browser/src/sink.tsx'; // tsx so the JSX case parses

describe('Trusted Types sink lint rule (#522)', () => {
  it('has an override carrying the plugin, so the rule is attached at all', () => {
    expect(ruleOverride).toBeDefined();
  });

  it.each([
    ['innerHTML assignment', 'el.innerHTML = html;'],
    ['innerHTML append', 'el.innerHTML += html;'],
    ['outerHTML assignment', 'el.outerHTML = html;'],
    ['iframe srcdoc assignment', 'frame.srcdoc = html;'],
    ['insertAdjacentHTML', "el.insertAdjacentHTML('beforeend', html);"],
    ['createContextualFragment', 'range.createContextualFragment(html);'],
    ['setHTMLUnsafe', 'el.setHTMLUnsafe(html);'],
    ['document.write', 'document.write(html);'],
    ['document.writeln', 'document.writeln(html);'],
    ['window.document.write', 'window.document.write(html);'],
    ['new Function', "new Function('return 1');"],
    ['Function call', "Function('return 1');"],
    ['eval', 'eval(code);'],
    ['window.eval', 'window.eval(code);'],
    ['globalThis.eval', 'globalThis.eval(code);'],
    ['self.eval', 'self.eval(code);'],
    ['outerHTML +=', 'el.outerHTML += html;'],
    ['outerHTML ||=', 'el.outerHTML ||= html;'],
    ['outerHTML &&=', 'el.outerHTML &&= html;'],
    ['outerHTML ??=', 'el.outerHTML ??= html;'],
    ['innerHTML &&=', 'el.innerHTML &&= html;'],
    ['innerHTML ??=', 'el.innerHTML ??= html;'],
    ['srcdoc ||=', 'frame.srcdoc ||= html;'],
    ['srcdoc &&=', 'frame.srcdoc &&= html;'],
    ['srcdoc ??=', 'frame.srcdoc ??= html;'],
    ['window.document.writeln', 'window.document.writeln(html);'],
    ['optional insertAdjacentHTML', "el?.insertAdjacentHTML('beforeend', html);"],
    ['optional createContextualFragment', 'range?.createContextualFragment(html);'],
    ['optional setHTMLUnsafe', 'el?.setHTMLUnsafe(html);'],
    ['optional parseFromString', "parser?.parseFromString(html, 'text/html');"],
    ['optional document.write', 'document?.write(html);'],
    ['optional document.writeln', 'document?.writeln(html);'],
    ['optional eval', 'eval?.(code);'],
    ['indirect eval', '(0, eval)(code);'],
    ['new window.Function', "new window.Function('return 1');"],
    ['new globalThis.Function', "new globalThis.Function('return 1');"],
    ['concatenated string setTimeout', "setTimeout('tick(' + n + ')', 10);"],
    ['optional-call insertAdjacentHTML', "el.insertAdjacentHTML?.('beforeend', html);"],
    ['optional-call string setInterval', "setInterval?.('tick()', 10);"],
    ['an optional iframe contentDocument write', 'frame.contentDocument?.write(html);'],
    ['an optional iframe contentDocument writeln', 'frame.contentDocument?.writeln(html);'],
    ['a non-null iframe contentDocument write', 'frame.contentDocument!.write(html);'],
    ['a non-null iframe contentDocument writeln', 'frame.contentDocument!.writeln(html);'],
    [
      'an optional iframe contentWindow document write',
      'frame.contentWindow?.document.write(html);',
    ],
    [
      'an optional iframe contentWindow document writeln',
      'frame.contentWindow?.document.writeln(html);',
    ],
    [
      'a non-null iframe contentWindow document write',
      'frame.contentWindow!.document.write(html);',
    ],
    [
      'a non-null iframe contentWindow document writeln',
      'frame.contentWindow!.document.writeln(html);',
    ],
    [
      'an iframe contentWindow optional document write',
      'frame.contentWindow.document?.write(html);',
    ],
    ['optional-call string setTimeout', "setTimeout?.('tick()', 10);"],
    ['member optional-call string setTimeout', "g.setTimeout?.('tick()', 10);"],
    ['member optional-call string setInterval', "g.setInterval?.('tick()', 10);"],
    ['concatenated string setInterval', "setInterval('tick(' + n + ')', 10);"],
    ['member concatenated string setTimeout', "g.setTimeout('tick(' + n + ')', 10);"],
    ['member concatenated string setInterval', "g.setInterval('tick(' + n + ')', 10);"],
    ['a longer concatenation', "setTimeout('a' + n + 'b' + n, 10);"],
    ['window.document optional write', 'window.document?.write(html);'],
    ['window.document optional writeln', 'window.document?.writeln(html);'],
    ['ownerDocument.write', 'el.ownerDocument.write(html);'],
    ['ownerDocument.writeln', 'el.ownerDocument.writeln(html);'],
    ['two-term optional-call concatenated setInterval', "setInterval?.('a' + n, 10);"],
    ['self.importScripts', 'self.importScripts(url);'],
    ['globalThis.importScripts', 'globalThis.importScripts(url);'],
    ['optional ownerDocument write', 'el.ownerDocument?.write(html);'],
    ['optional ownerDocument writeln', 'el.ownerDocument?.writeln(html);'],
    ['non-null ownerDocument write', 'el.ownerDocument!.write(html);'],
    ['non-null ownerDocument writeln', 'el.ownerDocument!.writeln(html);'],
    ['optional window.eval', 'window.eval?.(code);'],
    ['importScripts', 'importScripts(url);'],
    ['two-term concatenated setTimeout', "setTimeout('a' + n, 10);"],
    ['two-term concatenated setInterval', "setInterval('a' + n, 10);"],
    ['two-term member concatenated setTimeout', "g.setTimeout('a' + n, 10);"],
    ['two-term member concatenated setInterval', "g.setInterval('a' + n, 10);"],
    ['two-term optional-call concatenated setTimeout', "setTimeout?.('a' + n, 10);"],
    ['member optional-call concatenated setTimeout', "g.setTimeout?.('a' + n, 10);"],
    ['member optional-call concatenated setInterval', "g.setInterval?.('a' + n, 10);"],
    ['an iframe contentDocument.write', 'frame.contentDocument.write(html);'],
    ['an iframe contentDocument.writeln', 'frame.contentDocument.writeln(html);'],
    ['an iframe contentWindow.document.write', 'frame.contentWindow.document.write(html);'],
    ['an iframe contentWindow.document.writeln', 'frame.contentWindow.document.writeln(html);'],
    ['Document.parseHTMLUnsafe', 'Document.parseHTMLUnsafe(html);'],
    ['window.Function', "window.Function('return 1');"],
    ['self.Function', "self.Function('return 1');"],
    ['globalThis.Function', "globalThis.Function('return 1');"],
    ['new self.Function', "new self.Function('return 1');"],
    ['dangerouslySetInnerHTML', 'const view = <div dangerouslySetInnerHTML={{ __html: html }} />;'],
    ['innerHTML ||=', 'el.innerHTML ||= html;'],
    ['srcdoc +=', 'frame.srcdoc += html;'],
    ['parseFromString', "new DOMParser().parseFromString(html, 'text/html');"],
    ['member string setTimeout', "window.setTimeout('tick()', 10);"],
    ['member string setInterval', "g.setInterval('tick()', 10);"],
    ['string setTimeout', "setTimeout('tick()', 10);"],
    ['string setInterval', "setInterval('tick()', 10);"],
  ])('flags %s', (_name, code) => {
    expect(sinksIn(IN_SCOPE, `${code}\n`)).toBe(1);
  });

  it.each([
    ['textContent', 'el.textContent = text;'],
    ['setAttribute', "el.setAttribute('title', text);"],
    ['createElement', "document.createElement('div');"],
    ['function-argument setTimeout', 'setTimeout(() => tick(), 10);'],
    ['function-argument setInterval', 'setInterval(tick, 10);'],
    ['a stream write', 'stream.write(chunk);'],
    [
      'a type that merely names dangerouslySetInnerHTML',
      'type P = { dangerouslySetInnerHTML?: string };',
    ],
    ['an optional-call stream write', 'stream?.write(chunk);'],
    ['setTimeout with a function and a numeric sum', 'setTimeout(tick, 1 + 2);'],
    ['a method that is merely named eval', "repl.eval('1');"],
    ['member function setTimeout', 'g.setTimeout(() => tick(), 10);'],
    ['a property read', 'const html = el.innerHTML;'],
  ])('does not flag %s', (_name, code) => {
    expect(sinksIn(IN_SCOPE, `${code}\n`)).toBe(0);
  });

  it('honours the documented escape hatch (a biome-ignore with a justification)', () => {
    const code =
      "// biome-ignore lint/plugin: the string is a constant and the page has no Trusted Types policy\neval('1');\n";
    expect(sinksIn(IN_SCOPE, code)).toBe(0);
  });

  it('covers EVERY package directory the override names, in product source only', () => {
    const globs = ruleOverride?.includes ?? [];
    const covered = globs.flatMap((glob) => {
      const match = /^packages\/([^/*]+)\/src\/\*\*$/.exec(glob);
      return match ? [match[1] as string] : [];
    });
    // The browser-reachable packages the issue names must all be in it (a removed glob must fail here).
    for (const pkg of [
      'browser',
      'browser-utils',
      'capture',
      'core',
      'replay',
      'replay-canvas',
      'webview',
      'rrweb',
      'electron',
      'react',
      'vue',
      'svelte',
      'solid',
      'angular',
      'nextjs',
      'nuxt',
      'remix',
      'sveltekit',
      'astro',
      'webworker',
      'web-adapter',
      'adapter-kit',
      'bugsee',
      'performance',
      'opentelemetry',
      'integration-shims',
      'trackers',
      'util',
      'protocol',
      'types',
      'logger',
      'service',
    ]) {
      expect(covered, pkg).toContain(pkg);
    }
    for (const pkg of covered) {
      expect(sinksIn(`packages/${pkg}/src/sink.ts`, 'el.innerHTML = html;\n'), pkg).toBe(1);
    }
    expect(sinksIn('packages/replay/src/sink.test.ts', 'el.innerHTML = html;\n')).toBe(0);
    expect(sinksIn('packages/replay/src/sink.test.tsx', 'el.innerHTML = html;\n')).toBe(0);
  });

  it('leaves the server-only packages alone (they have no Trusted Types)', () => {
    for (const pkg of ['node', 'node-utils', 'express', 'bun']) {
      expect(sinksIn(`packages/${pkg}/src/sink.ts`, 'el.innerHTML = html;\n'), pkg).toBe(0);
    }
  });

  it('names real package directories only (a renamed package must not silently fall out of scope)', () => {
    const packages = new Set(readdirSync(join(ROOT, 'packages')));
    for (const glob of (ruleOverride?.includes ?? []).filter((g) => !g.startsWith('!'))) {
      const match = /^packages\/([^/*]+)\/src\/\*\*$/.exec(glob);
      expect(match, glob).not.toBeNull();
      expect(packages.has(match?.[1] as string), glob).toBe(true);
    }
  });

  // A package added later must be CLASSIFIED: in the override (browser-reachable) or here (never runs under a page's CSP:
  // server, edge, build-time tooling, test harnesses). Otherwise it would silently escape the rule.
  const NOT_BROWSER_REACHABLE = [
    'astro-e2e',
    'babel-plugin-component-annotate',
    'bun',
    'bundler-plugin-core',
    'cloudflare',
    'e2e-kit',
    'elysia',
    'express',
    'fastify',
    'hapi',
    'hono',
    'instrumentation-tests',
    'koa',
    'nestjs',
    'nextjs-e2e',
    'node',
    'node-utils',
    'nuxt-e2e',
    'nuxt4-legacy-e2e',
    'nuxt5-e2e',
    'nuxt5-nitro2-e2e',
    'svelte-plugin-component-annotate',
    'sveltekit-e2e',
    'vercel-edge',
    'vite-plugin',
    'webpack-plugin',
  ];

  it('classifies every package: in the override or explicitly not browser-reachable', () => {
    const covered = new Set(
      (ruleOverride?.includes ?? []).flatMap((glob) => {
        const match = /^packages\/([^/*]+)\/src\/\*\*$/.exec(glob);
        return match ? [match[1] as string] : [];
      }),
    );
    const unclassified = readdirSync(join(ROOT, 'packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((pkg) => !covered.has(pkg) && !NOT_BROWSER_REACHABLE.includes(pkg));
    expect(unclassified, 'add it to the biome.json override or to NOT_BROWSER_REACHABLE').toEqual(
      [],
    );
    for (const pkg of NOT_BROWSER_REACHABLE) {
      expect(covered.has(pkg), `${pkg} is both in the override and in the deny-list`).toBe(false);
    }
  });
});

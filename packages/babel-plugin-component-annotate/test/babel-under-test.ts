// Test-only (excluded from coverage and the bundle). The Babel major this test run executes against. `vitest.config.ts` aliases `@babel/core` and the two
// syntax plugins to their Babel 7 copies (`babel7-*` devDependency aliases) when BABEL_MAJOR=7, so the SAME
// suite runs against BOTH majors the plugin's `^7 || ^8` peer range promises to support. Everything the
// tests need from babel is re-exported here so no test imports `@babel/*` directly.
import type { PluginItem } from '@babel/core';

export { transformSync, types, version } from '@babel/core';

import syntaxJsx from '@babel/plugin-syntax-jsx';
import syntaxTypescript from '@babel/plugin-syntax-typescript';

export { syntaxJsx, syntaxTypescript };
export const EXPECTED_MAJOR = Number(process.env.BABEL_MAJOR ?? '8');

/** Parser plugins that make babel parse `.tsx`. Babel 7's `syntax-typescript` takes `isTSX`; Babel 8 REMOVED
 *  that option (TSX is spelled as the jsx + typescript syntax plugins together), so it is the one place the
 *  two majors need different configuration. */
export const tsxSyntaxPlugins: PluginItem[] =
  EXPECTED_MAJOR === 7 ? [[syntaxTypescript, { isTSX: true }]] : [syntaxJsx, syntaxTypescript];

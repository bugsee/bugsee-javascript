// Type-level guard, compiled by `tsconfig.babel7.json` (which maps `@babel/core` to Babel 7's
// `@types/babel__core`). It pins that the plugin's declared return type stays assignable to Babel 7's
// `PluginObj` — the default `tsc --noEmit` only sees Babel 8's own typings, so a later edit to the return
// type could otherwise break Babel 7 consumers' type-checking while CI stays green.
import type { PluginObj, PluginTarget } from '@babel/core';
import componentAnnotatePlugin from '../src/index';

export const asPluginObj: PluginObj = componentAnnotatePlugin({ types: null as never });
export const asPluginTarget: PluginTarget = componentAnnotatePlugin;

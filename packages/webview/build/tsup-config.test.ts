import type { Options } from 'tsup';
import { describe, expect, it } from 'vitest';
import config from '../tsup.config';
import { ENGINE_FLOOR, esbuildTargets } from './engine-floor';
import { SHIPPED_SCRIPTS } from './release-info';

const configs = (Array.isArray(config) ? config : [config]) as Options[];
const iife = configs.filter((c) => [c.format].flat().includes('iife'));

describe('the IIFE targets of tsup.config.ts', () => {
  it('builds exactly the three shipped scripts, under the names release-info and exports know', () => {
    const names = iife.flatMap((c) => Object.keys(c.entry as Record<string, string>)).sort();
    expect(names).toEqual(['bugsee-webview', 'bugsee-webview-frame', 'bugsee-webview-frame-mask']);
    for (const c of iife) {
      const [name] = Object.keys(c.entry as Record<string, string>);
      expect(Object.values(SHIPPED_SCRIPTS)).toContain(`${name}.iife.js`);
      expect((c.outExtension as () => { js: string })().js).toBe('.iife.js');
    }
  });

  it('applies the lean-core swap and writes a per-target metafile in EVERY IIFE build', () => {
    for (const c of iife) {
      const plugins = (c.esbuildPlugins ?? []).map((p) => p.name);
      expect(plugins).toEqual(['bugsee-lean-core', 'bugsee-metafile']);
      const options: { metafile?: boolean } = {};
      (c.esbuildOptions as (o: typeof options) => void)(options);
      expect(options.metafile).toBe(true);
    }
  });

  it('the package build leaves the IIFE files and their metafiles alone when it cleans dist', () => {
    const base = configs.find((c) => ![c.format].flat().includes('iife')) as Options;
    expect(base.clean).toEqual([
      '**/*',
      '!bugsee-webview.iife.js',
      '!bugsee-webview-frame.iife.js',
      '!bugsee-webview-frame-mask.iife.js',
      '!bugsee-webview-frame-mask.iife.js.map',
      '!*.metafile.json',
    ]);
    for (const c of iife) expect(c.clean).toBe(false);
  });

  it('writes a source map for the masking-only script alone, with no comment naming it in the script', () => {
    for (const c of iife) {
      const [name] = Object.keys(c.entry as Record<string, string>);
      const options: { sourcemap?: unknown } = {};
      (c.esbuildOptions as (o: typeof options) => void)(options);
      const mapped = name === 'bugsee-webview-frame-mask';
      expect(c.sourcemap).toBe(mapped);
      const esbuild: { sourcemap?: unknown } = {};
      (c.esbuildOptions as (o: typeof esbuild) => void)(esbuild);
      expect(esbuild.sourcemap).toBeUndefined(); // on esbuild alone the map would miss tsup's rewrite
      expect((c.plugins ?? []).map((p) => p.name)).toEqual(mapped ? ['bugsee-unnamed-map'] : []);
    }
  });

  it('is built for the engine floor, not for a language level', () => {
    for (const c of iife) expect(c.target).toEqual(esbuildTargets(ENGINE_FLOOR));
  });

  it('bundles self-contained and browser-targeted, never external', () => {
    for (const c of iife) {
      expect(c.platform).toBe('browser');
      expect(c.noExternal).toEqual([/.*/]);
      expect(c.minify).toBe(true);
    }
  });
});

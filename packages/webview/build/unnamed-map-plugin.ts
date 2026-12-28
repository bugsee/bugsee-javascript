/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Options } from 'tsup';

type Plugin = NonNullable<Options['plugins']>[number];

/**
 * Takes the `sourceMappingURL` comments (rollup's and tsup's own) off the built script: the map is written beside it for whoever symbolicates,
 * and a script a host injects into someone else's page must not name a file to be fetched from there (#927).
 */
export function unnamedMapPlugin(): Plugin {
  return {
    name: 'bugsee-unnamed-map',
    buildEnd({ writtenFiles }) {
      for (const { name } of writtenFiles) {
        if (name.endsWith('.js')) {
          const file = resolve(name);
          const code = readFileSync(file, 'utf8');
          writeFileSync(file, code.replace(/(?:\/\/# sourceMappingURL=\S+\n?)+$/, ''));
        }
      }
    },
  };
}

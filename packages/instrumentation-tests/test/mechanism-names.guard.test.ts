import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NETWORK_MECHANISMS, REPORT_MECHANISMS } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';

// Every `mechanism` literal in the repo's CODE must be one the upload contract declares.
//
// `NetworkMechanism` / `Mechanism` are derived from NETWORK_MECHANISMS / REPORT_MECHANISMS, and
// `packages/protocol/src/upload-contract.test.ts` pins those lists to upload-contract.schema.json, so a TYPED producer
// cannot emit a value the contract lacks. This guard covers what tsc cannot see: untyped JavaScript (the samples'
// `verify.mjs` checks keyed on `mechanism === 'sendBeacon'` long after the contract said `beacon`), Svelte/Vue sources,
// values cast through `as never`, and record-typed payloads. Docs are not scanned: dated history keeps old names.
const ALLOWED = new Set<string>([...NETWORK_MECHANISMS, ...REPORT_MECHANISMS]);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCAN_ROOTS = ['packages', 'samples'];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.claude',
  '.turbo',
  'coverage',
  'reports',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.angular',
]);
const SCANNED = /\.(ts|tsx|js|mjs|cjs|vue|svelte|astro)$/;
const SELF = fileURLToPath(import.meta.url);

/**
 * Deliberate off-contract values: `file` (repo-relative) → the values it may use. Each one is a NEGATIVE test of the
 * contract, never a producer.
 */
const EXEMPT: Record<string, readonly string[]> = {
  // `@ts-expect-error` proof that the type rejects the old beacon name.
  [join('packages', 'protocol', 'src', 'wire.test-d.ts')]: ['sendBeacon'],
  // A never-throw test passes an arbitrary value `as never`; it asserts the boundary, not the wire.
  [join('packages', 'web-adapter', 'src', 'never-throw-boundary.test.ts')]: ['vue'],
  // A `before` that sets an undeclared mechanism: assembly must send `programmatic` instead, and tell.
  [join('packages', 'core', 'src', 'client.test.ts')]: ['mine'],
  // A `before` leaving a keys-throwing source with an undeclared mechanism: assembly must send `programmatic` instead, and tell.
  [join('packages', 'core', 'src', 'client-hostile-fields.integration.test.ts')]: ['handled'],
  // A hostile-options test passes the options through `as never`; it asserts they reach `logException`, not the wire.
  [join('packages', 'web-adapter', 'src', 'hostile-arguments.test.ts')]: ['vue'],
};

// `mechanism: 'x'`, `mechanism?: "x"`, `mechanism === 'x'`, `mechanism !== \`x\``, and the JSON spelling `"mechanism":"x"`
// (as a raw-text check embeds it, e.g. `text.includes('"mechanism":"x"')`).
const PATTERNS = [
  /\bmechanism\??\s*(?::|===|!==|==|!=)\s*(['"`])([A-Za-z][\w.-]*)\1/g,
  /"mechanism"\s*:\s*"([A-Za-z][\w.-]*)"/g,
];

/** The mechanism values written as literals in `text`. */
export function mechanismLiterals(text: string): string[] {
  const out: string[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      out.push(match[match.length - 1] as string);
    }
  }
  return out;
}

/** Every scanned code file under `dir`. */
export function codeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...codeFiles(full));
    else if (SCANNED.test(entry) && full !== SELF) out.push(full);
  }
  return out;
}

/** `file: value` for every literal in `files` the contract does not declare (and the file is not exempt for). */
export function offenders(files: readonly string[], root: string): string[] {
  return files.flatMap((file) => {
    const rel = relative(root, file);
    const exempt = EXEMPT[rel] ?? [];
    return mechanismLiterals(readFileSync(file, 'utf8'))
      .filter((value) => !ALLOWED.has(value) && !exempt.includes(value))
      .map((value) => `${rel}: ${value}`);
  });
}

describe('mechanism literals match the upload contract', () => {
  it('extracts every spelling a producer or a check uses, and nothing else', () => {
    expect(
      mechanismLiterals(
        [
          "mechanism: 'a',",
          'mechanism?: "b"',
          'n.mechanism === `c`',
          "x.mechanism !== 'd'",
          'text.includes(\'"mechanism":"e"\')',
          "mechanismLabel: 'nope', origin: 'z'",
          'mechanism: someVariable',
        ].join('\n'),
      ).sort(),
    ).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('no code in packages/ or samples/ uses a mechanism the contract lacks', () => {
    const files = SCAN_ROOTS.flatMap((dir) => codeFiles(join(ROOT, dir)));
    expect(files.length).toBeGreaterThan(500); // not vacuous
    // and it does see the real producers (a broken pattern would find nothing and pass)
    const seen = new Set(files.flatMap((f) => mechanismLiterals(readFileSync(f, 'utf8'))));
    expect(seen).toContain('beacon');
    expect(seen).toContain('http');
    expect(seen).toContain('unhandledrejection');
    expect(offenders(files, ROOT)).toEqual([]);
  });

  it('the exemptions are still needed (a stale one would silently widen the contract)', () => {
    for (const [rel, values] of Object.entries(EXEMPT)) {
      const found = mechanismLiterals(readFileSync(join(ROOT, rel), 'utf8'));
      for (const value of values) expect(found, rel).toContain(value);
    }
  });

  it('probe: an off-contract literal in a scanned file IS reported; skipped dirs and unscanned types are not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mechanism-guard-'));
    try {
      writeFileSync(join(dir, 'verify.mjs'), "if (n.mechanism === 'sendBeacon') ok();\n");
      writeFileSync(join(dir, 'ok.ts'), "emit({ mechanism: 'beacon' });\n");
      writeFileSync(join(dir, 'notes.md'), "mechanism: 'sendBeacon'\n");
      mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'node_modules', 'dep.js'), "mechanism: 'sendBeacon'\n");
      expect(offenders(codeFiles(dir), dir)).toEqual(['verify.mjs: sendBeacon']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

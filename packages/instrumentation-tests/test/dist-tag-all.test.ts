import { describe, expect, it } from 'vitest';
import { plan, tagAll, validTagName } from '../../../scripts/dist-tag-all.mjs';

// A fake registry: `versions` is what `npm view name@v version` answers, `tags` what
// `npm view name dist-tags.<tag>` answers, and `dist-tag add` mutates `tags`.
function registry({
  versions = {} as Record<string, string[]>,
  tags = {} as Record<string, Record<string, string>>,
  failAdd = new Set<string>(),
} = {}) {
  const calls: string[][] = [];
  const npm = (args: string[]): string => {
    calls.push(args);
    const [cmd, a1 = '', a2 = '', a3 = ''] = args;
    const split = (spec: string) => ({
      name: spec.slice(0, spec.lastIndexOf('@')),
      version: spec.slice(spec.lastIndexOf('@') + 1),
    });
    if (cmd === 'view' && a2 === 'version') {
      const { name, version } = split(a1);
      if (versions[name]?.includes(version)) return version;
      throw Object.assign(new Error('E404'), { stderr: 'E404' });
    }
    if (cmd === 'view' && a2.startsWith('dist-tags.')) {
      const value = tags[a1]?.[a2.slice('dist-tags.'.length)];
      if (value === undefined) throw new Error('no tag');
      return value;
    }
    if (cmd === 'dist-tag' && a1 === 'add') {
      const { name, version } = split(a2);
      if (failAdd.has(name)) {
        throw Object.assign(new Error('E403'), { stdout: 'out:', stderr: '403 Forbidden' });
      }
      tags[name] = { ...tags[name], [a3]: version };
      return '';
    }
    throw new Error(`unexpected npm ${args.join(' ')}`);
  };
  return { npm, calls, tags };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, log: (t: string) => out.push(t), error: (t: string) => err.push(t) };
}

const A = { name: '@bugsee/a', version: '1.0.0-beta.2' };
const B = { name: '@bugsee/b', version: '1.0.0-beta.2' };

describe('validTagName', () => {
  it.each(['latest', 'beta', 'next-2', 'rc.1', 'pr_12'])('accepts %s', (tag) => {
    expect(validTagName(tag)).toBe(true);
  });
  it.each([
    undefined,
    '',
    '--dry-run',
    '1.0.0',
    'v1',
    'V2',
    '-x',
    'a b',
    'a/b',
    42,
  ])('rejects %s', (tag) => {
    expect(validTagName(tag)).toBe(false);
  });
});

describe('plan', () => {
  it('refuses a version that is not on npm, even if the tag already names it', () => {
    expect(plan({ version: '1', onRegistry: false, current: '1' })).toBe('missing');
  });
  it('skips a tag that already points at the version', () => {
    expect(plan({ version: '1', onRegistry: true, current: '1' })).toBe('skip');
  });
  it('moves a tag that points elsewhere or nowhere', () => {
    expect(plan({ version: '2', onRegistry: true, current: '1' })).toBe('move');
    expect(plan({ version: '2', onRegistry: true, current: '' })).toBe('move');
  });
});

describe('tagAll', () => {
  it('moves the tag on every package and reports the count', () => {
    const r = registry({
      versions: { [A.name]: [A.version], [B.name]: [B.version] },
      tags: { [A.name]: { latest: '1.0.0-beta.1' }, [B.name]: { latest: '1.0.0-beta.1' } },
    });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: false, packages: [A, B], npm: r.npm, ...o })).toBe(0);
    expect(r.tags[A.name]?.latest).toBe(A.version);
    expect(r.tags[B.name]?.latest).toBe(B.version);
    expect(r.calls.filter((c) => c[0] === 'dist-tag')).toEqual([
      ['dist-tag', 'add', `${A.name}@${A.version}`, 'latest'],
      ['dist-tag', 'add', `${B.name}@${B.version}`, 'latest'],
    ]);
    expect(o.out).toContain(`tag      ${A.name}: 'latest' 1.0.0-beta.1 -> ${A.version}`);
    expect(o.out.at(-1)).toBe("\nmoved 2, 0 already 'latest', of 2.");
    expect(o.err).toEqual([]);
  });

  it('reads the registry fresh, not from the cache', () => {
    const r = registry({ versions: { [A.name]: [A.version] } });
    tagAll({ tag: 'latest', dryRun: true, packages: [A], npm: r.npm, ...io() });
    for (const call of r.calls.filter((c) => c[0] === 'view'))
      expect(call).toContain('--prefer-online');
  });

  it('skips a package already tagged, so a re-run resumes (idempotent)', () => {
    const r = registry({
      versions: { [A.name]: [A.version], [B.name]: [B.version] },
      tags: { [A.name]: { latest: A.version } },
    });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: false, packages: [A, B], npm: r.npm, ...o })).toBe(0);
    expect(r.calls.filter((c) => c[0] === 'dist-tag')).toEqual([
      ['dist-tag', 'add', `${B.name}@${B.version}`, 'latest'],
    ]);
    expect(o.out).toContain(`skip     ${A.name}@${A.version} (already 'latest')`);
    expect(o.out).toContain(`tag      ${B.name}: 'latest' (none) -> ${B.version}`);
    expect(o.out.at(-1)).toBe("\nmoved 1, 1 already 'latest', of 2.");
  });

  it('a dry run changes nothing but reports what it would move', () => {
    const r = registry({
      versions: { [A.name]: [A.version], [B.name]: [B.version] },
      tags: { [B.name]: { latest: B.version } },
    });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: true, packages: [A, B], npm: r.npm, ...o })).toBe(0);
    expect(r.calls.some((c) => c[0] === 'dist-tag')).toBe(false);
    expect(r.tags[A.name]).toBeUndefined();
    expect(o.out).toContain(`dry-run  ${A.name}: 'latest' (none) -> ${A.version}`);
    expect(o.out.at(-1)).toBe("\nwould move 1, 1 already 'latest', of 2.");
  });

  // The workflow's dry run runs before anything is published, so the version is not on npm yet: the
  // preview must pass and say what it would do, or `release.sh --also-latest` never reaches the publish.
  it('a dry run of a not-yet-published version previews it and succeeds', () => {
    const r = registry({ tags: { [B.name]: { latest: '1.0.0-beta.1' } } });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: true, packages: [A, B], npm: r.npm, ...o })).toBe(0);
    expect(r.calls.some((c) => c[0] === 'dist-tag')).toBe(false);
    expect(o.err).toEqual([]);
    expect(o.out).toEqual([
      `dry-run  ${A.name}: 'latest' (none) -> ${A.version} (not published yet)`,
      `dry-run  ${B.name}: 'latest' 1.0.0-beta.1 -> ${B.version} (not published yet)`,
      "\nwould move 2, 0 already 'latest', of 2.",
    ]);
  });

  it('refuses to tag a version that is not on npm and stops before later packages', () => {
    const r = registry({ versions: { [B.name]: [B.version] } });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: false, packages: [A, B], npm: r.npm, ...o })).toBe(1);
    expect(o.err).toEqual([
      `${A.name}@${A.version} is not on npm; publish it before tagging it 'latest'.`,
    ]);
    expect(r.calls.some((c) => c[0] === 'dist-tag')).toBe(false);
    expect(r.calls.some((c) => c[1] === B.name || c[1] === `${B.name}@${B.version}`)).toBe(false);
  });

  it('stops at the first failed add, with npm output and the permission hint', () => {
    const r = registry({
      versions: { [A.name]: [A.version], [B.name]: [B.version] },
      failAdd: new Set([A.name]),
    });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: false, packages: [A, B], npm: r.npm, ...o })).toBe(1);
    expect(o.err[0]).toBe('out:403 Forbidden');
    expect(o.err[1]).toContain(`${A.name}: could not set 'latest'`);
    expect(o.err[1]).toContain('Allow npm dist-tag');
    expect(r.calls.some((c) => c[2] === `${B.name}@${B.version}`)).toBe(false);
    expect(o.out.some((t) => t.startsWith('\nmoved'))).toBe(false);
  });

  it('prints only the npm text it has when the failure carries no stdout/stderr', () => {
    const o = io();
    const npm = (args: string[]): string => {
      if (args[0] === 'view') return args[2] === 'version' ? A.version : '';
      throw new Error('boom');
    };
    expect(tagAll({ tag: 'beta', dryRun: false, packages: [A], npm, ...o })).toBe(1);
    expect(o.err[0]).toBe('');
  });

  it('rejects an invalid tag before touching the registry', () => {
    const r = registry();
    const o = io();
    expect(tagAll({ tag: '--dry-run', dryRun: false, packages: [A], npm: r.npm, ...o })).toBe(2);
    expect(tagAll({ tag: undefined, dryRun: false, packages: [A], npm: r.npm, ...o })).toBe(2);
    expect(r.calls).toEqual([]);
    expect(o.err[0]).toMatch(/^usage: /);
  });
});

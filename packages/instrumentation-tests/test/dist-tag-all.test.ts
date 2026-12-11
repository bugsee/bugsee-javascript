import { describe, expect, it } from 'vitest';
import { compareVersions, plan, tagAll, validTagName } from '../../../scripts/dist-tag-all.mjs';

// A fake registry: `versions` is what `npm view name@v version` answers, `tags` what
// `npm view name dist-tags --json` answers (the whole map), and `dist-tag add` mutates `tags`.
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
    if (cmd === 'view' && a2 === 'dist-tags' && a3 === '--json') {
      // The whole map, so a dotted tag name (rc.1) is read as one key, not a nested path.
      return JSON.stringify(tags[a1] ?? {});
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
    // npm refuses a tag that is a semver range; these are wildcard ranges ("any version").
    'x',
    'X',
    'x.x',
    'X.1',
    'x.x.x',
  ])('rejects %s', (tag) => {
    expect(validTagName(tag)).toBe(false);
  });
});

describe('compareVersions', () => {
  // Each row: a < b by semver precedence (semver.org §11).
  it.each([
    ['1.0.0', '2.0.0'],
    ['1.9.0', '1.10.0'],
    ['1.0.9', '1.0.10'],
    ['1.0.0-beta.9', '1.0.0-beta.10'],
    ['0.1.0-beta.10', '0.1.0'],
    ['1.0.0-alpha', '1.0.0-alpha.1'],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
    ['1.0.0-alpha.beta', '1.0.0-beta'],
    ['1.0.0-beta.11', '1.0.0-rc.1'],
    ['1.0.0-rc.1', '1.0.0'],
  ])('%s < %s', (a, b) => {
    expect(compareVersions(a, b)).toBeLessThan(0);
    expect(compareVersions(b, a)).toBeGreaterThan(0);
  });
  // Identifiers past Number.MAX_SAFE_INTEGER must still compare exactly (semver puts no limit on them).
  it('compares numeric parts beyond the safe integer range exactly', () => {
    expect(
      compareVersions('1.0.0-beta.9007199254740992', '1.0.0-beta.9007199254740993'),
    ).toBeLessThan(0);
    expect(compareVersions('9007199254740993.0.0', '9007199254740992.0.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.9')).toBeGreaterThan(0);
  });
  it('treats build metadata as equal and a version as equal to itself', () => {
    expect(compareVersions('1.2.3+a', '1.2.3+b')).toBe(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0-beta.1')).toBe(0);
  });
  it.each([
    ['', '1.0.0'],
    ['1.0.0', 'latest'],
    [undefined, '1.0.0'],
    ['1.0', '1.0.0'],
  ])('is undefined for a non-version (%s, %s)', (a, b) => {
    expect(compareVersions(a, b)).toBeUndefined();
  });
});

describe('plan', () => {
  it('refuses to move a tag back to a lower version', () => {
    expect(plan({ version: '1.1.1-beta.1', onRegistry: true, current: '1.2.0' })).toBe('downgrade');
    expect(plan({ version: '0.1.0-beta.9', onRegistry: true, current: '0.1.0-beta.10' })).toBe(
      'downgrade',
    );
  });
  it('moves a lower tag forward, including onto a newer prerelease', () => {
    expect(plan({ version: '0.1.0-beta.10', onRegistry: true, current: '0.1.0-beta.9' })).toBe(
      'move',
    );
  });
  // The pre-publish dry run sees the new version as not on npm yet; the downgrade must still be caught
  // there, or it only surfaces after the real publish.
  it('checks for a downgrade before checking whether the version is published', () => {
    expect(plan({ version: '1.0.0', onRegistry: false, current: '2.0.0' })).toBe('downgrade');
    expect(
      plan({ version: '1.0.0', onRegistry: false, current: '2.0.0', allowDowngrade: true }),
    ).toBe('missing');
  });
  it('moves back only when the downgrade is explicitly allowed', () => {
    expect(
      plan({ version: '1.1.1', onRegistry: true, current: '1.2.0', allowDowngrade: true }),
    ).toBe('move');
  });
  it('moves when the current value is not a comparable version', () => {
    expect(plan({ version: '1.0.0', onRegistry: true, current: 'weird' })).toBe('move');
  });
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

  it('refuses to move a tag backwards, in a dry run too, before any later package', () => {
    for (const dryRun of [false, true]) {
      const r = registry({
        versions: { [A.name]: [A.version], [B.name]: [B.version] },
        tags: { [A.name]: { latest: '2.0.0' } },
      });
      const o = io();
      expect(tagAll({ tag: 'latest', dryRun, packages: [A, B], npm: r.npm, ...o })).toBe(1);
      expect(o.err).toEqual([
        `${A.name}: 'latest' is 2.0.0, newer than ${A.version}; refusing to move it back. Pass --allow-downgrade if that is intended.`,
      ]);
      expect(r.calls.some((c) => c[0] === 'dist-tag')).toBe(false);
      expect(r.calls.some((c) => c[1] === B.name)).toBe(false);
    }
  });

  it('a pre-publish dry run (version not on npm yet) still refuses a downgrade', () => {
    const r = registry({ tags: { [A.name]: { latest: '2.0.0' } } });
    const o = io();
    expect(tagAll({ tag: 'latest', dryRun: true, packages: [A], npm: r.npm, ...o })).toBe(1);
    expect(o.err).toEqual([
      `${A.name}: 'latest' is 2.0.0, newer than ${A.version}; refusing to move it back. Pass --allow-downgrade if that is intended.`,
    ]);
  });

  it('reads a dotted tag name as one key, so the downgrade guard sees it', () => {
    const r = registry({
      versions: { [A.name]: [A.version] },
      tags: { [A.name]: { 'rc.1': '2.0.0' } },
    });
    const o = io();
    expect(tagAll({ tag: 'rc.1', dryRun: false, packages: [A], npm: r.npm, ...o })).toBe(1);
    expect(o.err[0]).toContain("'rc.1' is 2.0.0, newer than");
    expect(r.calls).toContainEqual(['view', A.name, 'dist-tags', '--json', '--prefer-online']);
  });

  it('treats an unreadable or non-string dist-tags answer as no tag', () => {
    for (const answer of ['not json', '', '{"latest":7}', 'null']) {
      const o = io();
      const npm = (args: string[]): string =>
        args[2] === 'version' ? A.version : args[0] === 'view' ? answer : '';
      expect(tagAll({ tag: 'latest', dryRun: true, packages: [A], npm, ...o })).toBe(0);
      expect(o.out[0]).toBe(`dry-run  ${A.name}: 'latest' (none) -> ${A.version}`);
    }
  });

  it('moves a tag backwards when allowDowngrade is set', () => {
    const r = registry({
      versions: { [A.name]: [A.version] },
      tags: { [A.name]: { latest: '2.0.0' } },
    });
    const o = io();
    expect(
      tagAll({
        tag: 'latest',
        dryRun: false,
        allowDowngrade: true,
        packages: [A],
        npm: r.npm,
        ...o,
      }),
    ).toBe(0);
    expect(r.tags[A.name]?.latest).toBe(A.version);
  });

  it('stops on a registry error that is not "not found", instead of calling the version missing', () => {
    const o = io();
    const npm = (args: string[]): string => {
      if (args[0] === 'view') {
        throw Object.assign(new Error('fetch failed'), {
          stdout: '',
          stderr: 'npm error code ETIMEDOUT',
        });
      }
      throw new Error('no writes expected');
    };
    expect(tagAll({ tag: 'latest', dryRun: true, packages: [A, B], npm, ...o })).toBe(1);
    expect(o.err).toEqual([
      'npm error code ETIMEDOUT',
      `${A.name}: could not read the registry. Nothing was changed for it; re-running resumes.`,
    ]);
    expect(o.out).toEqual([]);
  });

  it('reads an unknown package (E404, in stderr or the message) as not on npm', () => {
    for (const failure of [
      Object.assign(new Error('x'), { stderr: 'npm error code E404' }),
      new Error('404 Not Found - GET https://registry.npmjs.org/@bugsee%2fa'),
    ]) {
      const o = io();
      const npm = (): string => {
        throw failure;
      };
      expect(tagAll({ tag: 'latest', dryRun: false, packages: [A], npm, ...o })).toBe(1);
      expect(o.err).toEqual([
        `${A.name}@${A.version} is not on npm; publish it before tagging it 'latest'.`,
      ]);
    }
  });

  it('a registry error with no captured output still names the package', () => {
    const o = io();
    const npm = (): string => {
      throw new Error('spawn npm ENOENT');
    };
    expect(tagAll({ tag: 'latest', dryRun: false, packages: [A], npm, ...o })).toBe(1);
    expect(o.err).toEqual([
      '',
      `${A.name}: could not read the registry. Nothing was changed for it; re-running resumes.`,
    ]);
  });

  // The registry accepts a publish and only makes it readable minutes later, and this step runs right
  // after publish-all: a real run waits for the version instead of calling it "not on npm".
  it('waits, polling, for a just-published version to become readable, then tags it', () => {
    const r = registry({ tags: {} });
    let polls = 0;
    const lagging = (args: string[]): string => {
      if (args[0] === 'view' && args[2] === 'version' && ++polls < 3) return '';
      if (args[0] === 'view' && args[2] === 'version') return A.version;
      return r.npm(args);
    };
    const slept: number[] = [];
    const o = io();
    expect(
      tagAll({
        tag: 'latest',
        dryRun: false,
        packages: [A],
        npm: lagging,
        sleep: (ms: number) => slept.push(ms),
        maxWaitMs: 60_000,
        pollMs: 20_000,
        ...o,
      }),
    ).toBe(0);
    expect(slept).toEqual([20_000, 20_000]);
    expect(o.out.filter((t) => t.startsWith('waiting'))).toEqual([
      `waiting for the registry: ${A.name}@${A.version} is not readable yet`,
      `waiting for the registry: ${A.name}@${A.version} is not readable yet`,
    ]);
    expect(r.tags[A.name]?.latest).toBe(A.version);
  });

  it('gives up after the wait budget and says how long it waited', () => {
    const r = registry();
    const slept: number[] = [];
    const o = io();
    expect(
      tagAll({
        tag: 'latest',
        dryRun: false,
        packages: [A],
        npm: r.npm,
        sleep: (ms: number) => slept.push(ms),
        maxWaitMs: 50_000,
        pollMs: 20_000,
        ...o,
      }),
    ).toBe(1);
    expect(slept).toEqual([20_000, 20_000, 20_000]);
    expect(o.err).toEqual([
      `${A.name}@${A.version} is not on npm (waited 60 s); publish it before tagging it 'latest'.`,
    ]);
    expect(r.calls.filter((c) => c[2] === 'version')).toHaveLength(4);
  });

  it('without an injected sleep it still polls up to the budget (no pause)', () => {
    const r = registry();
    const o = io();
    expect(
      tagAll({
        tag: 'latest',
        dryRun: false,
        packages: [A],
        npm: r.npm,
        maxWaitMs: 2,
        pollMs: 1,
        ...o,
      }),
    ).toBe(1);
    expect(r.calls.filter((c) => c[2] === 'version')).toHaveLength(3);
  });

  it('a dry run never waits for the registry', () => {
    const r = registry();
    const slept: number[] = [];
    tagAll({
      tag: 'latest',
      dryRun: true,
      packages: [A],
      npm: r.npm,
      sleep: (ms: number) => slept.push(ms),
      maxWaitMs: 60_000,
      ...io(),
    });
    expect(slept).toEqual([]);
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

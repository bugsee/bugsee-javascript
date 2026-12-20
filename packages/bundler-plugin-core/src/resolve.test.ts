import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { measureArtifactSize } from './artifact-size';
import { flushPendingRegistrations, resetBuildLineupsForTests } from './build-lineup';
import type { UploadSourcemapsOptions, UploadSourcemapsResult } from './orchestrate';
import { relativeUnder, resolvePluginOptions, runPluginUpload } from './resolve';
import { BuildTimer, type TimedTask } from './timings';
import type { ResolveVcsMetadataOptions, VcsMetadata } from './vcs';

/**
 * Every `runPluginUpload` below injects this. Without it the real `resolveVcsMetadata` runs, which forks
 * `bugsee-cli vcs-metadata` — a real subprocess, and a test that depends on the machine's own git state.
 */
const noVcs = { resolveVcs: async (): Promise<undefined> => undefined };

/** VCS collection precedes the upload, so the upload starts a tick later than the call. */
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** No package.json anywhere: resolution falls through to the placeholders. */
const noPackage = {
  cwd: () => '/nowhere',
  readFile: (): string => {
    throw new Error('ENOENT');
  },
};

describe('resolvePluginOptions app identity', () => {
  const pkg = {
    cwd: () => '/app',
    readFile: (path: string): string => {
      if (path === '/app/package.json') {
        return '{"version":"4.5.6"}';
      }
      throw new Error('ENOENT');
    },
  };

  it('falls back to package.json version and CI commit, and defines both', () => {
    const r = resolvePluginOptions({}, { GITHUB_SHA: 'deadbeef' }, pkg);
    expect(r.appVersion).toBe('4.5.6');
    expect(r.appBuild).toBe('deadbeef');
    expect(r.identityDefines).toEqual({
      __BUGSEE_APP_VERSION__: '"4.5.6"',
      __BUGSEE_APP_BUILD__: '"deadbeef"',
    });
  });

  it('defines even without a token (the plugin is otherwise inactive)', () => {
    const r = resolvePluginOptions({}, {}, pkg);
    expect(r.enabled).toBe(false);
    expect(r.identityDefines).toEqual({ __BUGSEE_APP_VERSION__: '"4.5.6"' });
  });

  it('defines nothing when disabled, yet still resolves the values', () => {
    const r = resolvePluginOptions({ disabled: true, appVersion: '1.0.0' }, {}, pkg);
    expect(r.appVersion).toBe('1.0.0');
    expect(r.identityDefines).toEqual({});
  });

  it('does not define the placeholders', () => {
    expect(resolvePluginOptions({ appToken: 't' }, {}, noPackage).identityDefines).toEqual({});
  });

  it('survives a throwing process.cwd()', () => {
    const cwd = () => {
      throw new Error('ENOENT uv_cwd');
    };
    expect(() => resolvePluginOptions({}, {}, { cwd })).not.toThrow();
  });
});

describe('resolvePluginOptions', () => {
  it('a whitespace-only token (option or environment) is no token: the plugin stays off', () => {
    for (const r of [
      resolvePluginOptions({}, { BUGSEE_APP_TOKEN: '  ' }),
      resolvePluginOptions({ appToken: '\t' }, {}),
    ]) {
      expect(r.appToken).toBe('');
      expect(r.enabled).toBe(false);
    }
    // A real token is kept verbatim.
    expect(resolvePluginOptions({}, { BUGSEE_APP_TOKEN: ' t ' }).appToken).toBe(' t ');
  });

  it('treats a blank endpoint (option or variable) as unset', () => {
    expect(
      resolvePluginOptions({ appToken: 't' }, { BUGSEE_ENDPOINT: '  ' }).endpoint,
    ).toBeUndefined();
    expect(resolvePluginOptions({ appToken: 't', endpoint: '' }, {}).endpoint).toBeUndefined();
    expect(resolvePluginOptions({ appToken: 't', endpoint: ' https://x.test ' }, {}).endpoint).toBe(
      'https://x.test',
    );
    // A blank option is no option: the variable still applies, so the baseline lookup and the CLI agree.
    expect(
      resolvePluginOptions(
        { appToken: 't', endpoint: ' ' },
        { BUGSEE_ENDPOINT: 'https://env.test' },
      ).endpoint,
    ).toBe('https://env.test');
  });

  it('uses explicit options, preferring them over env vars', () => {
    const r = resolvePluginOptions(
      { appToken: 'opt-tok', appVersion: '2.0.0', appBuild: '9', endpoint: 'https://opt.test' },
      { BUGSEE_APP_TOKEN: 'env-tok', BUGSEE_ENDPOINT: 'https://env.test' },
    );
    expect(r.appToken).toBe('opt-tok');
    expect(r.appVersion).toBe('2.0.0');
    expect(r.appBuild).toBe('9');
    expect(r.endpoint).toBe('https://opt.test');
    expect(r.enabled).toBe(true);
  });

  it('falls back to env vars (token/endpoint/version/build)', () => {
    const r = resolvePluginOptions(
      {},
      {
        BUGSEE_APP_TOKEN: 'env-tok',
        BUGSEE_ENDPOINT: 'https://env.test',
        BUGSEE_APP_VERSION: '3.1.0',
        BUGSEE_APP_BUILD: '55',
      },
    );
    expect(r.appToken).toBe('env-tok');
    expect(r.endpoint).toBe('https://env.test');
    expect(r.appVersion).toBe('3.1.0');
    expect(r.appBuild).toBe('55');
    expect(r.enabled).toBe(true);
  });

  it('applies defaults (version 0.0.0, build 0, deleteMaps true, dryRun false)', () => {
    const r = resolvePluginOptions({ appToken: 't' }, {}, noPackage);
    expect(r.appVersion).toBe('0.0.0');
    expect(r.appBuild).toBe('0');
    expect(r.identityDefines).toEqual({});
    expect(r.deleteMaps).toBe(true);
    expect(r.dryRun).toBe(false);
    expect(r.endpoint).toBeUndefined();
  });

  it('is disabled (enabled=false) when there is no app token', () => {
    expect(resolvePluginOptions({}, {}).enabled).toBe(false);
  });

  it('is disabled when `disabled: true`, even with a token', () => {
    expect(resolvePluginOptions({ appToken: 't', disabled: true }, {}).enabled).toBe(false);
  });

  it('respects explicit deleteMaps:false / dryRun:true', () => {
    const r = resolvePluginOptions({ appToken: 't', deleteMaps: false, dryRun: true }, {});
    expect(r.deleteMaps).toBe(false);
    expect(r.dryRun).toBe(true);
  });
});

describe('runPluginUpload', () => {
  it('calls uploadSourcemaps with the resolved context when enabled', async () => {
    const uploadSourcemaps = vi.fn(async () => ({
      injected: true,
      uploaded: true,
      deletedMaps: [],
    }));
    const resolved = resolvePluginOptions(
      {
        appToken: 't',
        appVersion: '1.0.0',
        appBuild: '4',
        endpoint: 'https://e.test',
        deleteMaps: false,
      },
      {},
    );
    await runPluginUpload(resolved, '/out', { uploadSourcemaps, ...noVcs });
    // An EXACT match, deliberately: this is the whole contract handed to the orchestrator, and a field
    // silently dropped on the way through is exactly how `failOnError` would become inert.
    expect(uploadSourcemaps).toHaveBeenCalledWith({
      outDir: '/out',
      appToken: 't',
      appVersion: '1.0.0',
      appBuild: '4',
      endpoint: 'https://e.test',
      deleteMaps: false,
      dryRun: false,
      stripSourcesContent: false,
      failOnError: false,
      onNotice: expect.any(Function), // the plugin's notice sink (resolved.onNotice, else console.warn)
      outcome: expect.any(Object), // where the run learns the upload was confirmed, before any map is deleted
    });
  });

  it('does NOT call uploadSourcemaps when disabled', async () => {
    const uploadSourcemaps = vi.fn(async () => ({
      injected: true,
      uploaded: true,
      deletedMaps: [],
    }));
    const resolved = resolvePluginOptions({}, {}); // no token → disabled
    await runPluginUpload(resolved, '/out', { uploadSourcemaps, ...noVcs });
    expect(uploadSourcemaps).not.toHaveBeenCalled();
  });
});

// WAVE 7 — the failure policy has to be reachable from the PUBLIC option bag.
//
// `failOnError` existing on the internal orchestrator is worth nothing if a user cannot set it: the whole
// point is that a team decides whether a source-map upload may break their deploy.
describe('failOnError / onError plumbing', () => {
  it('defaults to NOT failing the build', () => {
    expect(resolvePluginOptions({ appToken: 'tok' }, {}).failOnError).toBe(false);
  });

  it('carries an explicit failOnError through', () => {
    expect(resolvePluginOptions({ appToken: 'tok', failOnError: true }, {}).failOnError).toBe(true);
  });

  it('hands both down to the orchestrator', async () => {
    const onError = vi.fn();
    const seen: Array<Record<string, unknown>> = [];
    const uploadSourcemaps = async (opts: Record<string, unknown>) => {
      seen.push(opts);
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    await runPluginUpload(
      resolvePluginOptions({ appToken: 'tok', failOnError: true, onError }, {}),
      'dist',
      { uploadSourcemaps: uploadSourcemaps as never, ...noVcs },
    );
    expect(seen[0]).toMatchObject({ failOnError: true, onError });
  });
});

// WAVE 7.5 — two pipelines over one directory.
//
// `writeBundle` fires once per OUTPUT. A multi-output config whose entries resolve to the same directory —
// `output: [{ dir: 'dist' }, { file: 'dist/legacy.js' }]`, both `dist` — starts two concurrent pipelines
// over one tree: one can be deleting maps (step 3) while the other is still reading them (steps 1-2).
describe('one pipeline per output directory', () => {
  /** An upload we can hold open, so overlap is observable rather than a race. */
  const held = () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const uploadSourcemaps = async (opts: { outDir: string }) => {
      started.push(opts.outDir);
      await gate;
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    return { started, release, uploadSourcemaps };
  };

  const resolved = resolvePluginOptions({ appToken: 'tok' }, {});

  it('joins a concurrent run for the SAME directory instead of starting a second', async () => {
    const h = held();
    const a = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    const b = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    await tick();
    expect(h.started).toEqual(['dist']);
    h.release();
    expect(await a).toEqual(await b); // …and the joiner gets the same result, not `undefined`
  });

  it('a second OUTPUT with its own ownFiles waits for the in-flight run and then runs itself (its maps are not "foreign")', async () => {
    const h = held();
    const seen: Array<{ ownFiles?: readonly string[] }> = [];
    const upload = async (opts: { outDir: string; ownFiles?: readonly string[] }) => {
      seen.push(opts);
      return h.uploadSourcemaps(opts);
    };
    const a = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['a.js', 'a.js.map'],
      ...noVcs,
    });
    const b = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['b.js', 'b.js.map'],
      ...noVcs,
    });
    await tick();
    expect(seen.map((o) => o.ownFiles)).toEqual([['a.js', 'a.js.map']]); // B has not started: no race over the tree
    h.release();
    await a;
    await tick();
    h.release();
    await b;
    expect(seen.map((o) => o.ownFiles)).toEqual([
      ['a.js', 'a.js.map'],
      ['b.js', 'b.js.map'],
    ]);
  });

  it("every output of one directory is told the OTHER outputs' names (so none uploads or reports another's maps)", async () => {
    const seen: Array<{ ownFiles?: readonly string[]; siblingOwnFiles?: readonly string[] }> = [];
    const upload = async (opts: {
      outDir: string;
      ownFiles?: readonly string[];
      siblingOwnFiles?: readonly string[];
    }) => {
      seen.push({ ownFiles: opts.ownFiles, siblingOwnFiles: opts.siblingOwnFiles });
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    const calls = ['a', 'b', 'c'].map((n) =>
      runPluginUpload(resolved, 'dist', {
        uploadSourcemaps: upload as never,
        ownFiles: [`${n}.js`, `${n}.js.map`],
        ...noVcs,
      }),
    );
    await Promise.all(calls);
    expect(seen).toHaveLength(3); // sequential: one pipeline per output, never concurrent
    expect(seen.map((x) => x.ownFiles?.[0])).toEqual(['a.js', 'b.js', 'c.js']);
    expect(seen[0]?.siblingOwnFiles?.slice().sort()).toEqual([
      'b.js',
      'b.js.map',
      'c.js',
      'c.js.map',
    ]);
    // a already finished (and handled its own maps), so only c is still pending when b runs
    expect(seen[1]?.siblingOwnFiles?.slice().sort()).toEqual(['c.js', 'c.js.map']);
    expect(seen[2]?.siblingOwnFiles).toEqual([]);
    // once everything settled, a later run sees no leftover siblings
    const later = await runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['z.js'],
      ...noVcs,
    });
    expect(later).toBeDefined();
    expect(seen[3]?.siblingOwnFiles).toEqual([]);
  });

  it('explicit siblings (announced at generateBundle) and pending ones are BOTH passed; another spelling of the directory is the same directory', async () => {
    const seen: Array<readonly string[] | undefined> = [];
    const upload = async (opts: { siblingOwnFiles?: readonly string[] }) => {
      seen.push(opts.siblingOwnFiles);
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    const a = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['a.js'],
      siblingOwnFiles: ['announced.js.map'],
      ...noVcs,
    });
    const b = runPluginUpload(resolved, './dist/', {
      uploadSourcemaps: upload as never,
      ownFiles: ['b.js'],
      ...noVcs,
    });
    await Promise.all([a, b]);
    expect(seen[0]?.slice().sort()).toEqual(['announced.js.map', 'b.js']);
    expect(seen[1]).toEqual([]);
  });

  it('a pending output of a NESTED directory is a sibling of the parent run, under its relative path', async () => {
    const seen: Array<readonly string[] | undefined> = [];
    const upload = async (opts: { siblingOwnFiles?: readonly string[] }) => {
      seen.push(opts.siblingOwnFiles);
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    await Promise.all([
      runPluginUpload(resolved, 'dist', {
        uploadSourcemaps: upload as never,
        ownFiles: ['p.js'],
        ...noVcs,
      }),
      runPluginUpload(resolved, 'dist/b', {
        uploadSourcemaps: upload as never,
        ownFiles: ['c.js'],
        ...noVcs,
      }),
      runPluginUpload(resolved, 'dist-other', {
        uploadSourcemaps: upload as never,
        ownFiles: ['o.js'],
        ...noVcs,
      }),
    ]);
    expect(seen[0]).toEqual(['b/c.js']); // not dist-other's (a prefix-named sibling directory)
    expect(seen[1]).toEqual([]);
  });

  it('a disabled plugin returns before any path resolution (a removed cwd must not make it reject)', async () => {
    const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('ENOENT: uv_cwd');
    });
    try {
      const off = { ...resolved, enabled: false };
      await expect(
        runPluginUpload(off, 'relative/dist', { ownFiles: ['a.js'] }),
      ).resolves.toBeUndefined();
    } finally {
      cwd.mockRestore();
    }
  });

  it('relativeUnder: a child directory whose NAME starts with two dots is still inside the parent', () => {
    expect(relativeUnder('/build/dist', '/build/dist/..chunks')).toBe('..chunks');
    expect(relativeUnder('/build/dist', '/build/dist')).toBe('');
    expect(relativeUnder('/build/dist', '/build/dist-other')).toBeUndefined();
    expect(relativeUnder('/build/dist', '/build')).toBeUndefined();
  });

  it('a failed in-flight run does not stop the waiting second output from running', async () => {
    const calls: string[] = [];
    let first = true;
    const upload = async (opts: { outDir: string; ownFiles?: readonly string[] }) => {
      calls.push(String(opts.ownFiles));
      if (first) {
        first = false;
        throw new Error('first run failed');
      }
      return { injected: true, uploaded: true, deletedMaps: [] };
    };
    const a = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['a.js'],
      ...noVcs,
    });
    const b = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      ownFiles: ['b.js'],
      ...noVcs,
    });
    await expect(a).rejects.toThrow('first run failed');
    await b;
    expect(calls).toEqual(['a.js', 'b.js']);
  });

  it("a run over the build's own files neither joins nor is joined, and registers from those bundles only", async () => {
    const h = held();
    const files = { scripts: ['dist/a.mjs'], maps: ['dist/a.mjs.map'] };
    const seen: Array<{ files?: unknown }> = [];
    const upload = async (opts: { outDir: string; files?: unknown }) => {
      seen.push(opts);
      return h.uploadSourcemaps(opts);
    };
    const collected: Array<() => Promise<string[]>> = [];
    const registerJsBuild = vi.fn(async (o: { collectDebugIds?: () => Promise<string[]> }) => {
      if (o.collectDebugIds) {
        collected.push(o.collectDebugIds);
      }
      return { registered: false as const, reason: 'not-release' as const };
    });
    const a = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      registerJsBuild: registerJsBuild as never,
      files,
      ...noVcs,
    });
    const b = runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: upload as never,
      registerJsBuild: registerJsBuild as never,
      files: { scripts: ['dist/b.cjs'], maps: ['dist/b.cjs.map'] },
      ...noVcs,
    });
    await tick();
    expect(h.started).toEqual(['dist', 'dist']); // two pipelines at once
    expect(seen.map((o) => o.files)).toEqual([
      files,
      { scripts: ['dist/b.cjs'], maps: ['dist/b.cjs.map'] },
    ]);
    h.release();
    await Promise.all([a, b]);
    // The slot map was never used: a later directory-wide run is not blocked or joined.
    const later = held();
    later.release();
    await runPluginUpload(resolved, 'dist', {
      uploadSourcemaps: later.uploadSourcemaps as never,
      ...noVcs,
    });
    expect(later.started).toEqual(['dist']);
    // Registration was handed a reader scoped to the build's own bundles (absent files: nothing, no throw).
    expect(collected).toHaveLength(2);
    expect(await collected[0]?.()).toEqual([]);
  });

  it('still runs a second pipeline for a DIFFERENT directory — the canary', async () => {
    const h = held();
    const a = runPluginUpload(resolved, 'dist-a', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    const b = runPluginUpload(resolved, 'dist-b', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    await tick();
    expect(h.started).toEqual(['dist-a', 'dist-b']);
    h.release();
    await Promise.all([a, b]);
  });

  it('runs again for the same directory on a LATER build (watch mode)', async () => {
    // Per-run, not permanent: `vite build --watch` legitimately rebuilds the same directory, and a
    // once-only guard would silently stop uploading after the first rebuild.
    const h = held();
    const first = runPluginUpload(resolved, 'dist-w', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    h.release();
    await first;
    await runPluginUpload(resolved, 'dist-w', {
      uploadSourcemaps: h.uploadSourcemaps as never,
      ...noVcs,
    });
    expect(h.started).toEqual(['dist-w', 'dist-w']);
  });

  it('releases the slot even when the run FAILS', async () => {
    // A guard that leaks its entry on failure would block every later build of that directory.
    const failing = async () => {
      throw new Error('boom');
    };
    await expect(
      runPluginUpload(resolved, 'dist-f', { uploadSourcemaps: failing as never, ...noVcs }),
    ).rejects.toThrow();
    const ok = vi.fn(async () => ({ injected: true, uploaded: true, deletedMaps: [] }));
    await runPluginUpload(resolved, 'dist-f', { uploadSourcemaps: ok as never, ...noVcs });
    expect(ok).toHaveBeenCalled();
  });
});

// ── SM-A4: build VCS metadata (the commit SHA) ────────────────────────────────────────────────────
// Why this lives on the plugin at all: when an uploaded source map carries no `sourcesContent`, the
// backend's only remaining way to show a frame's original source is to fetch it from the customer's
// connected repository — which needs the commit the build was made from. Nothing captured it before.

describe('resolvePluginOptions — VCS options', () => {
  it('resolves VCS metadata by default', () => {
    expect(resolvePluginOptions({ appToken: 't' }, {}).vcs).toBe(true);
  });

  it('can be turned off with `vcs: false`', () => {
    expect(resolvePluginOptions({ appToken: 't', vcs: false }, {}).vcs).toBe(false);
  });

  it('takes an explicit commit override, else BUGSEE_BUILD_COMMIT, else undefined', () => {
    const sha = 'a'.repeat(40);
    expect(resolvePluginOptions({ appToken: 't', commit: sha }, {}).commit).toBe(sha);
    expect(resolvePluginOptions({ appToken: 't' }, { BUGSEE_BUILD_COMMIT: sha }).commit).toBe(sha);
    expect(
      resolvePluginOptions({ appToken: 't', commit: sha }, { BUGSEE_BUILD_COMMIT: 'b'.repeat(40) })
        .commit,
    ).toBe(sha);
    expect(resolvePluginOptions({ appToken: 't' }, {}).commit).toBeUndefined();
  });

  it('passes a MALFORMED commit through RAW — validation happens in exactly one place', () => {
    // resolve.ts documents this: `resolveCommitOverride` is the single validator, so adding a second
    // check here is the drift the comment forbids. Without this test that mutation survives.
    expect(resolvePluginOptions({ appToken: 't', commit: 'not-a-sha' }, {}).commit).toBe(
      'not-a-sha',
    );
    expect(resolvePluginOptions({ appToken: 't' }, { BUGSEE_BUILD_COMMIT: 'HEAD' }).commit).toBe(
      'HEAD',
    );
  });

  it('does NOT report a commit from a dirty tree unless asked', () => {
    expect(resolvePluginOptions({ appToken: 't' }, {}).allowDirtyCommit).toBe(false);
    expect(
      resolvePluginOptions({ appToken: 't', allowDirtyCommit: true }, {}).allowDirtyCommit,
    ).toBe(true);
  });

  it('keeps projectRoot UNRESOLVED when not given — it must not touch process.cwd() eagerly', () => {
    // `resolvePluginOptions` runs synchronously from `bugseeUnpluginFactory` at config-evaluation time,
    // OUTSIDE every containment layer — not in `runPluginUpload`, not in `uploadSourcemaps`, not gated
    // on `failOnError`. `process.cwd()` THROWS (ENOENT, uncwd) when the process's working directory has
    // been unlinked, which a build script that recreates its own directory really does. Calling it here
    // would fail the build from a plugin whose entire contract is that it cannot — and it would do so
    // even for a fully disabled plugin, since this field was computed before `enabled` is consulted.
    expect(resolvePluginOptions({ appToken: 't' }, {}).projectRoot).toBeUndefined();
    expect(resolvePluginOptions({ appToken: 't', projectRoot: '/repo' }, {}).projectRoot).toBe(
      '/repo',
    );
  });

  it('resolves projectRoot for a DISABLED plugin without touching the filesystem either', () => {
    expect(resolvePluginOptions({}, {}).projectRoot).toBeUndefined();
  });
});

describe('runPluginUpload — VCS metadata collection', () => {
  const sha = 'a'.repeat(40);

  it('resolves the VCS metadata and hands it to uploadSourcemaps', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => ({
        commit_sha: sha,
        branch: 'main',
      }),
    );
    const resolved = resolvePluginOptions(
      { appToken: 't', projectRoot: '/repo', commit: sha, allowDirtyCommit: true },
      {},
      noPackage,
    );
    await runPluginUpload(resolved, '/out-vcs-1', { uploadSourcemaps, resolveVcs });

    expect(resolveVcs).toHaveBeenCalledWith({
      projectRoot: '/repo',
      enabled: true,
      commit: sha,
      allowDirtyCommit: true,
      // The env was ALREADY consulted at this layer, so the resolver must not reach for `process.env`
      // behind the seam — an ambient BUGSEE_BUILD_COMMIT would otherwise defeat an injected env.
      env: {},
      onNotice: expect.any(Function),
    });
    // The FULL bag, exactly — `toMatchObject` is recursively partial, so it would not notice a field
    // dropped on the way through, which is precisely how the plumbing breaks.
    expect(uploadSourcemaps.mock.calls[0]?.[0]).toEqual({
      outDir: '/out-vcs-1',
      appToken: 't',
      appVersion: '0.0.0',
      appBuild: '0',
      endpoint: undefined,
      deleteMaps: true,
      dryRun: false,
      stripSourcesContent: false,
      failOnError: false,
      onNotice: expect.any(Function),
      outcome: expect.any(Object),
      vcs: { commit_sha: sha, branch: 'main' },
    });
  });

  it('OMITS the vcs key entirely when nothing was resolved, rather than sending an empty object', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => undefined,
    );
    const resolved = resolvePluginOptions({ appToken: 't' }, {});
    await runPluginUpload(resolved, '/out-vcs-2', { uploadSourcemaps, resolveVcs });
    expect(uploadSourcemaps.mock.calls[0]?.[0]).not.toHaveProperty('vcs');
  });

  it('does not call the resolver AT ALL when the plugin user turned VCS off', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => undefined,
    );
    const resolved = resolvePluginOptions({ appToken: 't', vcs: false }, {});
    await runPluginUpload(resolved, '/out-vcs-3', { uploadSourcemaps, resolveVcs });
    // Short-circuited at this layer rather than inside the resolver, so a disabled feature resolves no
    // cwd, spawns nothing, and has no path on which it could fail.
    expect(resolveVcs).not.toHaveBeenCalled();
    expect(uploadSourcemaps.mock.calls[0]?.[0]).not.toHaveProperty('vcs');
  });

  it('defaults projectRoot to the cwd LAZILY, at collection time rather than construction time', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => undefined,
    );
    const resolved = resolvePluginOptions({ appToken: 't' }, {});
    await runPluginUpload(resolved, '/out-vcs-lazy', { uploadSourcemaps, resolveVcs });
    expect(resolveVcs.mock.calls[0]?.[0].projectRoot).toBe(process.cwd());
  });

  it('does NOT resolve the cwd at all when VCS is disabled', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => undefined,
    );
    const resolved = resolvePluginOptions({ appToken: 't', vcs: false }, {});
    await runPluginUpload(resolved, '/out-vcs-off-cwd', { uploadSourcemaps, resolveVcs });
    expect(resolveVcs).not.toHaveBeenCalled();
  });

  it('collects independently per output directory — no shared cross-instance memo', async () => {
    // A per-root memo was tried and REMOVED. Bundlers call `writeBundle` sequentially (vite awaits each
    // `bundle.write`), so an in-flight memo never fired for the multi-output case it was added for,
    // while a module-level map shared across every plugin instance in the process meant a second
    // instance configured `allowDirtyCommit: false` could join a result collected WITH it — recording
    // a SHA for a dirty tree, the exact invariant this feature exists to protect.
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const resolveVcs = async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => {
      calls += 1;
      await gate;
      return { commit_sha: sha };
    };
    const resolved = resolvePluginOptions({ appToken: 't', projectRoot: '/shared-root' }, {});
    const a = runPluginUpload(resolved, '/out-multi-a', { uploadSourcemaps, resolveVcs });
    const b = runPluginUpload(resolved, '/out-multi-b', { uploadSourcemaps, resolveVcs });
    release();
    await Promise.all([a, b]);
    expect(calls).toBe(2);
    // …and BOTH outputs still get the metadata — dedupe must not mean "the second one loses it".
    expect(uploadSourcemaps.mock.calls[0]?.[0]).toMatchObject({ vcs: { commit_sha: sha } });
    expect(uploadSourcemaps.mock.calls[1]?.[0]).toMatchObject({ vcs: { commit_sha: sha } });
  });

  it('re-collects on a LATER build of the same root — a commit made mid-watch must be picked up', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    let calls = 0;
    const resolveVcs = async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => {
      calls += 1;
      return { commit_sha: sha };
    };
    const resolved = resolvePluginOptions({ appToken: 't', projectRoot: '/watch-root' }, {});
    await runPluginUpload(resolved, '/out-watch-1', { uploadSourcemaps, resolveVcs });
    await runPluginUpload(resolved, '/out-watch-2', { uploadSourcemaps, resolveVcs });
    expect(calls).toBe(2);
  });

  it('routes a VCS notice to the plugin’s onNotice sink, prefixed — NOT to onError', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const notices: string[] = [];
    const errors: unknown[] = [];
    const resolveVcs = async (o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => {
      o.onNotice?.('the tree was dirty');
      return undefined;
    };
    const resolved = resolvePluginOptions(
      {
        appToken: 't',
        projectRoot: '/notice-root',
        onNotice: (m) => notices.push(m),
        onError: (e) => errors.push(e),
      },
      {},
    );
    await runPluginUpload(resolved, '/out-notice', { uploadSourcemaps, resolveVcs });
    expect(notices).toEqual(['[bugsee] the tree was dirty']);
    // `onError` is documented as taking a contained FAILURE and everywhere else receives an `Error`;
    // hosts do `e.message` / `e instanceof Error` / fail-the-pipeline-if-non-empty on it. A plain
    // informational string about a dirty tree breaks all three.
    expect(errors).toEqual([]);
  });

  it('falls back to a console warning when no onNotice sink is configured', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = async (o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => {
      o.onNotice?.('no sink configured');
      return undefined;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const resolved = resolvePluginOptions({ appToken: 't', projectRoot: '/warn-root-2' }, {});
      await runPluginUpload(resolved, '/out-warn-2', { uploadSourcemaps, resolveVcs });
      expect(warn).toHaveBeenCalledWith('[bugsee] no sink configured');
    } finally {
      warn.mockRestore();
    }
  });

  it('reports what it captured on a DRY RUN — the documented way to confirm capture works', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: false,
        deletedMaps: [],
      }),
    );
    const notices: string[] = [];
    const resolveVcs = async (): Promise<VcsMetadata | undefined> => ({ commit_sha: sha });
    const resolved = resolvePluginOptions(
      { appToken: 't', dryRun: true, projectRoot: '/dry', onNotice: (m) => notices.push(m) },
      {},
    );
    await runPluginUpload(resolved, '/out-dry', { uploadSourcemaps, resolveVcs });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(sha);
  });

  it('says so on a DRY RUN when nothing was captured', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: false,
        deletedMaps: [],
      }),
    );
    const notices: string[] = [];
    const resolveVcs = async (): Promise<VcsMetadata | undefined> => undefined;
    const resolved = resolvePluginOptions(
      { appToken: 't', dryRun: true, projectRoot: '/dry2', onNotice: (m) => notices.push(m) },
      {},
    );
    await runPluginUpload(resolved, '/out-dry2', { uploadSourcemaps, resolveVcs });
    expect(notices).toEqual(['[bugsee] no VCS metadata was captured for this build']);
  });

  it('KEEPS the captured metadata when a dry-run notice sink throws', async () => {
    // The dry-run diagnostic calls the sink DIRECTLY, inside the try whose catch discards the metadata
    // — so an unguarded throw here cost the caller the whole VcsMetadata object (branch, repo,
    // provider, everything), which is the precise trade the resolver's contract says never to make.
    // The resolver guards its own notices; this pins the same property at the layer that OWNS the sink.
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: false,
        deletedMaps: [],
      }),
    );
    const resolveVcs = async (): Promise<VcsMetadata | undefined> => ({ commit_sha: sha });
    const resolved = resolvePluginOptions(
      {
        appToken: 't',
        dryRun: true,
        projectRoot: '/dry-throw',
        onNotice: () => {
          throw new Error('logger exploded');
        },
      },
      {},
    );
    const result = await runPluginUpload(resolved, '/out-dry-throw', {
      uploadSourcemaps,
      resolveVcs,
    });
    expect(result?.injected).toBe(true);
    expect(uploadSourcemaps.mock.calls[0]?.[0]).toMatchObject({ vcs: { commit_sha: sha } });
  });

  it('survives a throwing console.warn on the default sink path', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: false,
        deletedMaps: [],
      }),
    );
    const resolveVcs = async (): Promise<VcsMetadata | undefined> => ({ commit_sha: sha });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('stdout is closed');
    });
    try {
      const resolved = resolvePluginOptions(
        { appToken: 't', dryRun: true, projectRoot: '/dry-warn-throw' },
        {},
      );
      const result = await runPluginUpload(resolved, '/out-dry-warn-throw', {
        uploadSourcemaps,
        resolveVcs,
      });
      expect(uploadSourcemaps.mock.calls[0]?.[0]).toMatchObject({ vcs: { commit_sha: sha } });
      expect(result?.injected).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('stays SILENT about capture on a normal (non-dry) build', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const notices: string[] = [];
    const resolveVcs = async (): Promise<VcsMetadata | undefined> => ({ commit_sha: sha });
    const resolved = resolvePluginOptions(
      { appToken: 't', projectRoot: '/quiet', onNotice: (m) => notices.push(m) },
      {},
    );
    await runPluginUpload(resolved, '/out-quiet', { uploadSourcemaps, resolveVcs });
    expect(notices).toEqual([]);
  });

  it('CONTAINS a process.cwd() that throws — an unlinked working directory must not fail the build', async () => {
    // `process.cwd()` throws ENOENT/uncwd when the directory has been unlinked, which a build script
    // that removes and recreates its own directory really does. The upload must still run.
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => ({
        commit_sha: sha,
      }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory, uv_cwd');
    });
    try {
      const resolved = resolvePluginOptions({ appToken: 't' }, {});
      const result = await runPluginUpload(resolved, '/out-uncwd', {
        uploadSourcemaps,
        resolveVcs,
      });
      expect(result?.uploaded).toBe(true);
      expect(resolveVcs).not.toHaveBeenCalled();
      expect(uploadSourcemaps.mock.calls[0]?.[0]).not.toHaveProperty('vcs');
    } finally {
      cwd.mockRestore();
    }
  });

  it('never lets a VCS failure break the upload — the maps still ship', async () => {
    const uploadSourcemaps = vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );
    const resolveVcs = vi.fn(
      async (_o: ResolveVcsMetadataOptions): Promise<VcsMetadata | undefined> => {
        throw new Error('resolver blew up');
      },
    );
    const resolved = resolvePluginOptions({ appToken: 't' }, {});
    const result = await runPluginUpload(resolved, '/out-vcs-4', { uploadSourcemaps, resolveVcs });
    expect(result?.uploaded).toBe(true);
    expect(uploadSourcemaps).toHaveBeenCalledTimes(1);
    expect(uploadSourcemaps.mock.calls[0]?.[0]).not.toHaveProperty('vcs');
  });
});

describe('runPluginUpload — the real VCS resolver is the default', () => {
  const upload = () =>
    vi.fn(
      async (_o: UploadSourcemapsOptions): Promise<UploadSourcemapsResult> => ({
        injected: true,
        uploaded: true,
        deletedMaps: [],
      }),
    );

  it('actually CALLS resolveVcsMetadata when no seam is injected', async () => {
    const uploadSourcemaps = upload();
    const sha = 'c'.repeat(40);
    // The real resolver, exercised end to end with nothing stubbed at this layer. `BUGSEE_CLI_PATH`
    // points at a binary that fails, so `bugsee-cli vcs-metadata` yields nothing and no network or git
    // state is involved; the commit can then ONLY have come from the real resolver reading the real
    // override. Severing the default to `async () => undefined` — the mutation the previous version of
    // this test could not see — makes the `vcs` key vanish and this fail.
    const previousCli = process.env.BUGSEE_CLI_PATH;
    process.env.BUGSEE_CLI_PATH = '/nonexistent/bugsee-cli-that-cannot-run';
    try {
      const resolved = resolvePluginOptions({ appToken: 't', commit: sha }, {});
      await runPluginUpload(resolved, '/out-vcs-default-a', { uploadSourcemaps });
      expect(uploadSourcemaps.mock.calls[0]?.[0]).toMatchObject({ vcs: { commit_sha: sha } });
    } finally {
      if (previousCli === undefined) {
        delete process.env.BUGSEE_CLI_PATH;
      } else {
        process.env.BUGSEE_CLI_PATH = previousCli;
      }
    }
  });

  it('never even CALLS the resolver when VCS is off, explicit commit or not', async () => {
    const uploadSourcemaps = upload();
    const resolved = resolvePluginOptions(
      { appToken: 't', vcs: false, commit: 'd'.repeat(40) },
      {},
    );
    await runPluginUpload(resolved, '/out-vcs-default-b', { uploadSourcemaps });
    expect(uploadSourcemaps).toHaveBeenCalledTimes(1);
    // This layer returns BEFORE the resolver, so `enabled: false` is never passed to anything and this
    // test cannot see the resolver's own off-switch — `vcs.test.ts` is what pins that half. What this
    // asserts is the half that lives here: nothing is called, nothing is recorded, even with a valid
    // explicit commit.
    expect(uploadSourcemaps.mock.calls[0]?.[0]).not.toHaveProperty('vcs');
  });
});

describe('stripSourcesContent', () => {
  it('defaults to off and passes through when set', () => {
    // The option is useless if it stops at the plugin surface: the whole point is that it reaches
    // `bugsee-cli`, which is what removes the source.
    expect(resolvePluginOptions({ appToken: 't' }, {}).stripSourcesContent).toBe(false);
    expect(
      resolvePluginOptions({ appToken: 't', stripSourcesContent: true }, {}).stripSourcesContent,
    ).toBe(true);
  });
});

// Web-build registration. The public option bag is
// where a team decides, so each part of the decision has to be reachable from it.
describe('resolvePluginOptions — build registration', () => {
  it("registers release builds by default — Android's and iOS's own default", () => {
    expect(resolvePluginOptions({ appToken: 't' }, {}).registerBuild).toBe('release');
  });

  it('takes an explicit setting, including false', () => {
    expect(resolvePluginOptions({ appToken: 't', registerBuild: 'always' }, {}).registerBuild).toBe(
      'always',
    );
    expect(resolvePluginOptions({ appToken: 't', registerBuild: false }, {}).registerBuild).toBe(
      false,
    );
  });

  it('falls back to BUGSEE_REGISTER_BUILD, which a CI job can set without touching the config', () => {
    expect(
      resolvePluginOptions({ appToken: 't' }, { BUGSEE_REGISTER_BUILD: 'always' }).registerBuild,
    ).toBe('always');
    expect(
      resolvePluginOptions({ appToken: 't' }, { BUGSEE_REGISTER_BUILD: 'false' }).registerBuild,
    ).toBe(false);
  });

  it('prefers the explicit option over the env var', () => {
    expect(
      resolvePluginOptions(
        { appToken: 't', registerBuild: false },
        { BUGSEE_REGISTER_BUILD: 'always' },
      ).registerBuild,
    ).toBe(false);
  });

  it('ignores an unrecognised BUGSEE_REGISTER_BUILD rather than guessing', () => {
    // A typo must not silently turn registration ON for every debug build, or OFF for releases.
    expect(
      resolvePluginOptions({ appToken: 't' }, { BUGSEE_REGISTER_BUILD: 'yes' }).registerBuild,
    ).toBe('release');
  });

  it('resolves the size check from the sizeCheck option and BUGSEE_SIZE_CHECK_*, off by default', () => {
    expect(resolvePluginOptions({ appToken: 't' }, {}).sizeCheck).toEqual({ enabled: false });
    expect(
      resolvePluginOptions(
        { appToken: 't', sizeCheck: { enabled: true, failPercent: 10 } },
        { BUGSEE_SIZE_CHECK_FAIL_PCT: '99', BUGSEE_SIZE_CHECK_WARNING_BYTES: '5' },
      ).sizeCheck,
    ).toEqual({ enabled: true, failPercent: 10, warningBytes: 5 });
  });

  it('carries packageId and NODE_ENV through', () => {
    const resolved = resolvePluginOptions(
      { appToken: 't', packageId: 'com.acme.web' },
      { NODE_ENV: 'production' },
    );
    expect(resolved.packageId).toBe('com.acme.web');
    expect(resolved.nodeEnv).toBe('production');
  });
});

describe('resolvePluginOptions — dependencies', () => {
  const dep = (
    options: Parameters<typeof resolvePluginOptions>[0] extends infer O ? O : never,
    env = {},
  ) => resolvePluginOptions({ appToken: 't', ...options }, env).dependencies;

  it('is on, runtime scope, 5000 entries by default', () => {
    expect(dep({})).toEqual({ enabled: true, scope: 'runtime', maxCount: 5000 });
  });

  it('takes the options, a bare boolean standing for `enabled`', () => {
    expect(dep({ dependencies: false })).toEqual({
      enabled: false,
      scope: 'runtime',
      maxCount: 5000,
    });
    expect(dep({ dependencies: true })).toEqual({
      enabled: true,
      scope: 'runtime',
      maxCount: 5000,
    });
    expect(dep({ dependencies: { enabled: false, scope: 'all', maxCount: 12 } })).toEqual({
      enabled: false,
      scope: 'all',
      maxCount: 12,
    });
  });

  it('takes the environment, which CI can set without touching the config', () => {
    expect(
      dep(
        {},
        {
          BUGSEE_DEPENDENCIES_ENABLED: 'false',
          BUGSEE_DEPENDENCIES_SCOPE: 'all',
          BUGSEE_DEPENDENCIES_MAX_COUNT: '25',
        },
      ),
    ).toEqual({ enabled: false, scope: 'all', maxCount: 25 });
    expect(dep({}, { BUGSEE_DEPENDENCIES_ENABLED: ' TRUE ' }).enabled).toBe(true);
    expect(dep({}, { BUGSEE_DEPENDENCIES_ENABLED: '0' }).enabled).toBe(false);
    expect(dep({}, { BUGSEE_DEPENDENCIES_ENABLED: '1' }).enabled).toBe(true);
    expect(dep({}, { BUGSEE_DEPENDENCIES_SCOPE: ' runtime ' }).scope).toBe('runtime');
  });

  it('an explicit option beats the environment, field by field', () => {
    expect(
      dep(
        { dependencies: { scope: 'runtime' } },
        {
          BUGSEE_DEPENDENCIES_SCOPE: 'all',
          BUGSEE_DEPENDENCIES_MAX_COUNT: '9',
          BUGSEE_DEPENDENCIES_ENABLED: 'false',
        },
      ),
    ).toEqual({ enabled: false, scope: 'runtime', maxCount: 9 });
    expect(
      dep(
        { dependencies: { enabled: true, maxCount: 3 } },
        { BUGSEE_DEPENDENCIES_ENABLED: 'false', BUGSEE_DEPENDENCIES_MAX_COUNT: '9' },
      ),
    ).toMatchObject({ enabled: true, maxCount: 3 });
  });

  it('a non-boolean `enabled` from untyped config is not a setting', () => {
    const bad = { enabled: 'false' } as unknown as { enabled: boolean };
    expect(dep({ dependencies: bad }).enabled).toBe(true);
    expect(dep({ dependencies: bad }, { BUGSEE_DEPENDENCIES_ENABLED: 'false' }).enabled).toBe(
      false,
    );
  });

  it('ignores an unknown scope from untyped config, falling back to the environment, then the default', () => {
    const bad = { scope: 'dev' } as unknown as { scope: 'all' };
    expect(dep({ dependencies: bad }).scope).toBe('runtime');
    expect(dep({ dependencies: bad }, { BUGSEE_DEPENDENCIES_SCOPE: 'all' }).scope).toBe('all');
  });

  it('ignores an unrecognised environment value rather than guessing', () => {
    expect(
      dep(
        {},
        {
          BUGSEE_DEPENDENCIES_ENABLED: 'maybe',
          BUGSEE_DEPENDENCIES_SCOPE: 'dev',
          BUGSEE_DEPENDENCIES_MAX_COUNT: 'lots',
        },
      ),
    ).toEqual({ enabled: true, scope: 'runtime', maxCount: 5000 });
    expect(dep({}, { BUGSEE_DEPENDENCIES_MAX_COUNT: '  ' }).maxCount).toBe(5000);
  });

  it('truncates a fractional cap and clamps a negative one to zero; a non-finite option falls back', () => {
    expect(dep({ dependencies: { maxCount: 12.9 } }).maxCount).toBe(12);
    expect(dep({ dependencies: { maxCount: -4 } }).maxCount).toBe(0);
    expect(dep({ dependencies: { maxCount: Number.NaN } }).maxCount).toBe(5000);
    expect(dep({}, { BUGSEE_DEPENDENCIES_MAX_COUNT: '-1' }).maxCount).toBe(0);
    // an unusable option falls through to the environment, like `enabled` and `scope`
    const bad = { maxCount: '10' } as unknown as { maxCount: number };
    expect(dep({ dependencies: bad }, { BUGSEE_DEPENDENCIES_MAX_COUNT: '7' }).maxCount).toBe(7);
    expect(
      dep({ dependencies: { maxCount: Number.NaN } }, { BUGSEE_DEPENDENCIES_MAX_COUNT: '7' })
        .maxCount,
    ).toBe(7);
  });

  it('records the package manager that is running the build', () => {
    expect(
      resolvePluginOptions({ appToken: 't' }, { npm_config_user_agent: 'yarn/1.22.22' })
        .packageManagerAgent,
    ).toBe('yarn/1.22.22');
    expect(resolvePluginOptions({ appToken: 't' }, {}).packageManagerAgent).toBeUndefined();
  });
});

describe('runPluginUpload — build registration', () => {
  const uploaded = async (): Promise<UploadSourcemapsResult> => ({
    injected: true,
    uploaded: true,
    deletedMaps: [],
  });

  it('registerOnly registers the build without stamping, uploading or deleting anything', async () => {
    const uploadSourcemaps = vi.fn(async () => uploaded());
    const registerJsBuild = vi.fn(async () => ({
      registered: true as const,
      dryRun: false,
      payload: {} as never,
    }));
    const resolved = resolvePluginOptions(
      { appToken: 't', appVersion: '1.0.0', appBuild: '4', registerBuild: 'always' },
      {},
    );
    const timer = new BuildTimer();
    const result = await runPluginUpload(resolved, '/out/dist', {
      ...noVcs,
      uploadSourcemaps,
      registerJsBuild,
      registerOnly: true,
      timer,
      files: { scripts: ['/out/dist/a.js'], maps: [] },
    });
    expect(uploadSourcemaps).not.toHaveBeenCalled();
    expect(timer.tasks().map((t) => t.path)).toEqual([]); // no upload phase to time
    expect(registerJsBuild).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      injected: false,
      uploaded: false,
      deletedMaps: [],
      build: { registered: true },
    });
  });

  it('registers after the source-map upload, with the same build context', async () => {
    const order: string[] = [];
    const uploadSourcemaps = vi.fn(async () => {
      order.push('upload');
      return uploaded();
    });
    const registerJsBuild = vi.fn(async () => {
      order.push('register');
      return { registered: false as const, reason: 'not-release' as const };
    });
    const vcs: VcsMetadata = { commit_sha: 'a'.repeat(40) };
    const resolved = resolvePluginOptions(
      {
        appToken: 't',
        appVersion: '1.0.0',
        appBuild: '4',
        endpoint: 'https://e.test',
        packageId: 'com.acme.web',
        registerBuild: 'always',
        dryRun: true,
        failOnError: true,
      },
      { NODE_ENV: 'production' },
    );

    await runPluginUpload(resolved, '/out/dist', {
      uploadSourcemaps,
      registerJsBuild,
      resolveVcs: async () => vcs,
      bundler: { isProduction: true, configuration: 'production' },
    });

    // AFTER: the bundles it reads ids from are stamped by the upload's inject step.
    expect(order).toEqual(['upload', 'register']);
    expect(registerJsBuild).toHaveBeenCalledWith({
      outDir: '/out/dist',
      appToken: 't',
      appVersion: '1.0.0',
      appBuild: '4',
      endpoint: 'https://e.test',
      setting: 'always',
      sizeCheck: { enabled: false },
      bundler: { isProduction: true, configuration: 'production' },
      env: { NODE_ENV: 'production' },
      packageId: 'com.acme.web',
      packageIdFixed: true,
      // The package that BUILT this output is the nearest one above it, not the process's cwd — in
      // a monorepo those differ.
      projectRoot: '/out/dist',
      // On by default, runtime scope, the Android cap.
      dependencies: { enabled: true, scope: 'runtime', maxCount: 5000 },
      onNotice: expect.any(Function),
      vcs,
      // No hook measured this build: only the plugin's own phase exists (and registration sends none of it).
      timings: [expect.objectContaining({ path: 'bugsee:sourcemaps', category: 'bugsee' })],
      dryRun: true,
      failOnError: true,
    });
  });

  it('passes the dependency settings and the running package manager through', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const resolved = resolvePluginOptions(
      { appToken: 't', dependencies: { scope: 'all', maxCount: 7 } },
      { npm_config_user_agent: 'pnpm/9.1.0 npm/? node/v22.0.0' },
    );
    await runPluginUpload(resolved, '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      ...noVcs,
    });
    expect(registerJsBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        dependencies: { enabled: true, scope: 'all', maxCount: 7 },
        packageManagerAgent: 'pnpm/9.1.0 npm/? node/v22.0.0',
      }),
    );
  });

  it('hands registration the files to measure: explicit, else the build own names, else none', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const resolved = resolvePluginOptions({ appToken: 't' }, {});
    const run = (extra: Record<string, unknown>) =>
      runPluginUpload(resolved, '/out/dist', {
        uploadSourcemaps: vi.fn(async () => uploaded()),
        registerJsBuild,
        resolveVcs: async () => undefined,
        ...extra,
      });
    const lastCall = () =>
      (registerJsBuild.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];

    await run({
      artifactFiles: ['/out/dist/x.js'],
      ownFiles: ['y.js'],
      artifactDir: '/out/static',
    });
    expect(lastCall().artifactFiles).toEqual(['/out/dist/x.js']);
    expect(lastCall().artifactDir).toBe('/out/static');

    // The bundler's own names (relative to the output; webpack's `?query` is not on disk).
    await run({ ownFiles: ['a.js', 'css/b.css?v=1'] });
    expect(lastCall().artifactFiles).toEqual([
      resolvePath('/out/dist', 'a.js'),
      resolvePath('/out/dist', 'css/b.css'),
    ]);
    expect(lastCall()).not.toHaveProperty('artifactDir');

    await run({});
    expect(lastCall()).not.toHaveProperty('artifactFiles');
  });

  it('hands the registration the integration`s framework and plugin version, under what the bundler reported', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const resolved = resolvePluginOptions(
      {
        appToken: 't',
        framework: { name: 'next', version: '16.0.1' },
        pluginVersion: '1.2.3',
      },
      {},
    );
    await runPluginUpload(resolved, '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      bundler: { buildSystem: { name: 'webpack', version: '5.101.0' }, pluginVersion: '4.5.6' },
      ...noVcs,
    });
    expect(registerJsBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        bundler: {
          framework: { name: 'next', version: '16.0.1' },
          // The bundler hook`s own value wins over the option.
          pluginVersion: '4.5.6',
          buildSystem: { name: 'webpack', version: '5.101.0' },
        },
      }),
    );
  });

  it("routes a dependency notice through the plugin's onNotice", async () => {
    const onNotice = vi.fn();
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    await runPluginUpload(resolvePluginOptions({ appToken: 't', onNotice }, {}), '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      ...noVcs,
    });
    const passed = (
      registerJsBuild.mock.calls[0] as unknown as [{ onNotice: (m: string) => void }]
    )[0].onNotice;
    passed('hello');
    expect(onNotice).toHaveBeenCalledWith('[bugsee] hello');
  });

  it('an integration`s explicit framework outranks one the bundler hook detected, which is kept when none was given', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const detected = { name: 'sveltekit', version: '2.0.0' };
    for (const [given, expected] of [
      [
        { name: 'nuxt', version: '4.1.0' },
        { name: 'nuxt', version: '4.1.0' },
      ],
      [undefined, detected],
    ] as const) {
      registerJsBuild.mockClear();
      const resolved = resolvePluginOptions(
        { appToken: 't', ...(given !== undefined ? { framework: given } : {}) },
        {},
      );
      await runPluginUpload(resolved, '/out', {
        uploadSourcemaps: uploaded,
        registerJsBuild,
        bundler: { framework: detected },
        ...noVcs,
      });
      expect(registerJsBuild).toHaveBeenCalledWith(
        expect.objectContaining({ bundler: { framework: expected } }),
      );
    }
  });

  it("registers the timer's phases with the plugin's own upload phase added, complete before registering", async () => {
    let t = 1000;
    const timer = new BuildTimer(() => (t += 100));
    timer.record('build:transform', 'transform', 0, 500);
    let seen: readonly TimedTask[] = [];
    await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild: async (o) => {
        seen = o.timings ?? [];
        return { registered: false, reason: 'not-release' };
      },
      timer,
      ...noVcs,
    });
    expect(seen).toEqual([
      { path: 'build:transform', category: 'transform', startMs: 0, endMs: 500 },
      { path: 'bugsee:sourcemaps', category: 'bugsee', startMs: 1100, endMs: 1200, upload: true },
    ]);
  });

  it('closes the plugin phase even when the upload throws (failOnError)', async () => {
    const timer = new BuildTimer();
    await expect(
      runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
        uploadSourcemaps: async () => {
          throw new Error('boom');
        },
        timer,
        ...noVcs,
      }),
    ).rejects.toThrow('boom');
    expect(timer.tasks().map((t) => t.path)).toEqual(['bugsee:sourcemaps']);
  });

  it('hands registration the files to measure: explicit, else the build own names, else none', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const resolved = resolvePluginOptions({ appToken: 't' }, {});
    const run = (extra: Record<string, unknown>) =>
      runPluginUpload(resolved, '/out/dist', {
        uploadSourcemaps: vi.fn(async () => uploaded()),
        registerJsBuild,
        resolveVcs: async () => undefined,
        ...extra,
      });
    const lastCall = () =>
      (registerJsBuild.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];

    await run({
      artifactFiles: ['/out/dist/x.js'],
      ownFiles: ['y.js'],
      artifactDir: '/out/static',
    });
    expect(lastCall().artifactFiles).toEqual(['/out/dist/x.js']);
    expect(lastCall().artifactDir).toBe('/out/static');

    // The bundler's own names (relative to the output; webpack's `?query` is not on disk).
    await run({ ownFiles: ['a.js', 'css/b.css?v=1'] });
    expect(lastCall().artifactFiles).toEqual([
      resolvePath('/out/dist', 'a.js'),
      resolvePath('/out/dist', 'css/b.css'),
    ]);
    expect(lastCall()).not.toHaveProperty('artifactDir');

    await run({});
    expect(lastCall()).not.toHaveProperty('artifactFiles');
  });

  it('looks for package.json from an explicit projectRoot when one is given', async () => {
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const resolved = resolvePluginOptions({ appToken: 't', projectRoot: '/repo/app' }, {});
    await runPluginUpload(resolved, '/repo/app/dist', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      ...noVcs,
    });
    expect(registerJsBuild).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: '/repo/app' }),
    );
  });

  it('reports the registration outcome alongside the upload result', async () => {
    const outcome = {
      registered: true as const,
      dryRun: false,
      payload: { uuid: 'u', format: 'js' as const, version: '1', build: '1' },
    };
    const result = await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild: async () => outcome,
      ...noVcs,
    });
    expect(result).toEqual({ injected: true, uploaded: true, deletedMaps: [], build: outcome });
  });

  it('still registers when the source-map upload failed and was contained', async () => {
    // A build exists whether or not its maps reached the server; the two are independent records.
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
      uploadSourcemaps: async () => ({ injected: false, uploaded: false, deletedMaps: [] }),
      registerJsBuild,
      ...noVcs,
    });
    expect(registerJsBuild).toHaveBeenCalledOnce();
  });

  it('forwards onError so both steps report through the same sink', async () => {
    const onError = vi.fn();
    const registerJsBuild = vi.fn(async () => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    await runPluginUpload(resolvePluginOptions({ appToken: 't', onError }, {}), '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      ...noVcs,
    });
    expect(registerJsBuild).toHaveBeenCalledWith(expect.objectContaining({ onError }));
  });

  it('does not register at all for a disabled plugin', async () => {
    const registerJsBuild = vi.fn();
    await runPluginUpload(resolvePluginOptions({}, {}), '/out', {
      uploadSourcemaps: uploaded,
      registerJsBuild,
      ...noVcs,
    });
    expect(registerJsBuild).not.toHaveBeenCalled();
  });
});

describe('runPluginUpload — in-build stamping', () => {
  it('tells the orchestrator the bundles were already stamped', async () => {
    const uploadSourcemaps = vi.fn(async () => ({
      injected: true,
      uploaded: true,
      deletedMaps: [],
    }));
    await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
      uploadSourcemaps,
      registerJsBuild: async () => ({ registered: false, reason: 'not-release' }),
      preStamped: true,
      ...noVcs,
    });
    expect(uploadSourcemaps).toHaveBeenCalledWith(expect.objectContaining({ preStamped: true }));
  });
});

describe('runPluginUpload — re-sealing', () => {
  const stubs = () => ({
    uploadSourcemaps: vi.fn(async (_options: unknown) => ({
      injected: true,
      uploaded: true,
      deletedMaps: [] as string[],
    })),
    registerJsBuild: async () => ({ registered: false as const, reason: 'not-release' as const }),
    ...noVcs,
  });

  it('forwards resealSri and resealDirs to the orchestrator', async () => {
    const deps = stubs();
    await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', {
      ...deps,
      resealSri: true,
      resealDirs: ['/out', '/server'],
      verifyDirs: ['/'],
    });
    expect(deps.uploadSourcemaps).toHaveBeenCalledWith(
      expect.objectContaining({
        resealSri: true,
        resealDirs: ['/out', '/server'],
        verifyDirs: ['/'],
      }),
    );
  });

  it('sends neither when not asked, so every other caller is unchanged', async () => {
    const deps = stubs();
    await runPluginUpload(resolvePluginOptions({ appToken: 't' }, {}), '/out', deps);
    const sent = deps.uploadSourcemaps.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect('resealSri' in sent).toBe(false);
    expect('resealDirs' in sent).toBe(false);
    expect('verifyDirs' in sent).toBe(false);
  });
});

describe('runPluginUpload: one build record per lineup (#412)', () => {
  afterEach(() => resetBuildLineupsForTests());
  const resolved = resolvePluginOptions(
    { appToken: 'tok', appVersion: '1.0.0', appBuild: '7', registerBuild: 'always' },
    {},
  );
  const upload = vi.fn(async () => ({ uploaded: 0 }) as never);
  const run = (outDir: string, role: 'client' | 'server' | undefined, registerJsBuild: unknown) =>
    runPluginUpload(resolved, outDir, {
      uploadSourcemaps: upload as never,
      registerJsBuild: registerJsBuild as never,
      ...(role !== undefined ? { role } : {}),
      ...noVcs,
    });
  const registered = () =>
    vi.fn(async (_options?: unknown) => ({
      registered: true as const,
      dryRun: false,
      payload: {} as never,
    }));

  it('a dry run states no role: it never claims the lineup a real build registers', async () => {
    const dry = resolvePluginOptions(
      {
        appToken: 'tok',
        appVersion: '1.0.0',
        appBuild: '7',
        registerBuild: 'always',
        dryRun: true,
      },
      {},
    );
    const dryRegister = registered();
    await runPluginUpload(dry, '/out/dry', {
      uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
      registerJsBuild: dryRegister as never,
      role: 'client',
      ...noVcs,
    });
    // registered at once (no gate), and the lineup is still free for the real build
    expect(dryRegister).toHaveBeenCalledTimes(1);
    const real = registered();
    await runPluginUpload(resolved, '/out/real', {
      uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
      registerJsBuild: real as never,
      role: 'client',
      ...noVcs,
    });
    expect(real).toHaveBeenCalledTimes(1);
  });

  it('a package lookup that fails does not fail the build: the lineup just has no package', async () => {
    const register = registered();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-pkg-')));
    try {
      const spy = vi.spyOn(process, 'cwd').mockImplementation(() => {
        throw new Error('ENOENT: uv_cwd');
      });
      try {
        await runPluginUpload(
          resolvePluginOptions(
            {
              appToken: 'tok',
              appVersion: '1.0.0',
              appBuild: '7',
              registerBuild: 'always',
              projectRoot: '.',
            },
            {},
          ),
          root,
          {
            uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
            registerJsBuild: register as never,
            role: 'client',
            ...noVcs,
          },
        );
      } finally {
        spy.mockRestore();
      }
      expect(register).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the deferred registration sends the package that selected the lineup', async () => {
    const register = registered();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-pkgid-')));
    try {
      writeFileSync(join(root, 'package.json'), '{"name":"server-app"}');
      await runPluginUpload(resolved, root, {
        uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
        registerJsBuild: register as never,
        role: 'server',
        ...noVcs,
      });
      rmSync(join(root, 'package.json'));
      await flushPendingRegistrations();
      expect(register.mock.calls[0]?.[0]).toMatchObject({ packageId: 'server-app' });
      // Found by lookup, not set by the user: the notice check may compare it.
      expect(register.mock.calls[0]?.[0]).not.toHaveProperty('packageIdFixed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the bundler root on as the dependency list start, and nothing when none was reported (#420)', async () => {
    const register = vi.fn(async (_options: unknown) => ({
      registered: false as const,
      reason: 'not-release' as const,
    }));
    const run = (extra: Record<string, unknown>) =>
      runPluginUpload(
        { ...resolvePluginOptions({ appToken: 't', registerBuild: 'always' }, {}), ...extra },
        '/out/deps-root',
        {
          uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
          registerJsBuild: register as never,
          ...noVcs,
        },
      );
    await run({ bundlerRoot: '/repo/apps/web', projectRoot: '/repo' });
    await run({ projectRoot: '/repo' });
    expect(register.mock.calls[0]?.[0]).toMatchObject({
      dependenciesRoot: '/repo/apps/web',
      projectRoot: '/repo',
    });
    expect(register.mock.calls[1]?.[0]).not.toHaveProperty('dependenciesRoot');
  });

  const runOwn = (outDir: string, register: unknown) =>
    runPluginUpload(resolved, outDir, {
      uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
      registerJsBuild: register as never,
      role: 'server',
      ...noVcs,
    });

  it('a held output carries the size measured when it was written, not one read at the flush (#448)', async () => {
    const register = registered();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-size-')));
    try {
      const out = join(root, 'prerender');
      mkdirSync(out);
      writeFileSync(join(out, 'a.js'), `x;\n//# debugId=11111111-1111-4111-8111-111111111111\n`);
      writeFileSync(join(out, 'b.js'), 'y'.repeat(100));
      writeFileSync(join(out, 'a.js.map'), 'z'.repeat(500));
      await runOwn(out, register);
      const expected = await measureArtifactSize(out);
      expect(expected).toBeGreaterThan(100);
      rmSync(out, { recursive: true, force: true });
      await flushPendingRegistrations();
      const sent = register.mock.calls[0]?.[0] as {
        measureArtifactSize: (
          dir: string,
          files?: readonly string[],
        ) => Promise<number | undefined>;
      };
      expect(await sent.measureArtifactSize(out)).toBe(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the held size honors artifactDir and artifactFiles', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-size2-')));
    try {
      const out = join(root, 'server');
      const other = join(root, 'client');
      mkdirSync(out);
      mkdirSync(other);
      writeFileSync(join(out, 'a.js'), 'a'.repeat(10));
      writeFileSync(join(out, 'own.js'), 'b'.repeat(7));
      writeFileSync(join(other, 'c.js'), 'c'.repeat(300));
      const sizeOf = async (extra: Record<string, unknown>): Promise<number | undefined> => {
        resetBuildLineupsForTests();
        const register = registered();
        await runPluginUpload(resolved, out, {
          uploadSourcemaps: vi.fn(async () => ({ uploaded: 0 }) as never) as never,
          registerJsBuild: register as never,
          role: 'server',
          ...extra,
          ...noVcs,
        });
        await flushPendingRegistrations();
        const sent = register.mock.calls[0]?.[0] as {
          measureArtifactSize: () => Promise<number | undefined>;
        };
        return sent.measureArtifactSize();
      };
      expect(await sizeOf({})).toBe(17);
      expect(await sizeOf({ artifactDir: other })).toBe(300);
      expect(await sizeOf({ artifactFiles: [join(out, 'own.js')] })).toBe(7);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('an output measured as empty or missing carries no size', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-size3-')));
    try {
      for (const dir of [join(root, 'empty'), '/definitely/not/here']) {
        resetBuildLineupsForTests();
        mkdirSync(join(root, 'empty'), { recursive: true });
        const register = registered();
        await runOwn(dir, register);
        await flushPendingRegistrations();
        const sent = register.mock.calls[0]?.[0] as {
          measureArtifactSize: () => Promise<number | undefined>;
        };
        expect(await sent.measureArtifactSize()).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('measures after the upload step and from ownFiles, for a client output too', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-size4-')));
    try {
      writeFileSync(join(root, 'a.js'), 'a'.repeat(10));
      writeFileSync(join(root, 'sibling.js'), 'b'.repeat(500));
      const register = registered();
      await runPluginUpload(resolved, root, {
        // the upload step stamps the bundle: the bytes it appends are part of the size
        uploadSourcemaps: vi.fn(async () => {
          writeFileSync(join(root, 'a.js'), 'a'.repeat(25));
          return { uploaded: 0 } as never;
        }) as never,
        registerJsBuild: register as never,
        role: 'client',
        ownFiles: ['a.js'],
        ...noVcs,
      });
      const sent = register.mock.calls[0]?.[0] as {
        measureArtifactSize: () => Promise<number | undefined>;
      };
      expect(await sent.measureArtifactSize()).toBe(25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('registers a client output, and not the server output of the same release, whichever finishes first', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-order-')));
    try {
      const out = (name: string, id: string): string => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.js'), `x;\n//# debugId=${id}\n`);
        return dir;
      };
      const client = out('client', '22222222-2222-4222-8222-222222222222');
      const server = out('server', '33333333-3333-4333-8333-333333333333');
      for (const order of [
        [server, client],
        [client, server],
      ]) {
        resetBuildLineupsForTests();
        const register = registered();
        const results = [];
        for (const dir of order) {
          results.push(await run(dir, dir === client ? 'client' : 'server', register));
        }
        const label = order.map((d) => d.slice(root.length + 1)).join(' then ');
        // registered by the client output itself, before anything is flushed
        expect(register, label).toHaveBeenCalledTimes(1);
        expect(register.mock.calls[0]?.[0], label).toMatchObject({ outDir: client });
        await flushPendingRegistrations();
        expect(register, label).toHaveBeenCalledTimes(1);
        expect(results.filter((r) => r?.build !== undefined)).toHaveLength(1);
      }
      // the source-map upload ran for every output regardless
      expect(upload).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still registers a server-only release, at the end', async () => {
    const register = registered();
    const result = await run('only-server', 'server', register);
    expect(result?.build).toBeUndefined();
    expect(register).not.toHaveBeenCalled();
    await flushPendingRegistrations();
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).toMatchObject({ outDir: 'only-server' });
  });

  it('a build that will not register states no role and reads nothing (registerBuild: false / not a release)', async () => {
    const off = resolvePluginOptions({ appToken: 'tok', registerBuild: false }, {});
    const register = registered();
    await runPluginUpload(off, 'o', {
      uploadSourcemaps: upload as never,
      registerJsBuild: register as never,
      role: 'server',
      ...noVcs,
    });
    await flushPendingRegistrations();
    // handed straight to registerJsBuild (which declines), never held for the end of the process
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).not.toHaveProperty('collectDebugIds');
  });

  it('registers every output that states no role, as before', async () => {
    const register = registered();
    await run('a', undefined, register);
    await run('b', undefined, register);
    expect(register).toHaveBeenCalledTimes(2);
  });

  it('keeps packages apart: a client output of one package does not silence the server-only output of another', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-pkg-')));
    try {
      for (const name of ['a', 'b']) {
        mkdirSync(join(root, name, 'dist'), { recursive: true });
        writeFileSync(join(root, name, 'package.json'), JSON.stringify({ name: `pkg-${name}` }));
      }
      const register = registered();
      await run(join(root, 'a', 'dist'), 'client', register);
      await run(join(root, 'b', 'dist'), 'server', register);
      await flushPendingRegistrations();
      expect(register).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a client output with no stamped bundle does not shadow a server output that has ids', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-empty-')));
    try {
      const stamped = (dir: string, id: string | undefined) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), '{"name":"p"}');
        writeFileSync(
          join(dir, 'a.js'),
          `console.log(1);\n${id === undefined ? '' : `//# debugId=${id}\n`}`,
        );
      };
      const server = join(root, 'server');
      const client = join(root, 'client');
      stamped(server, '11111111-1111-4111-8111-111111111111');
      stamped(client, undefined);
      // server first (Astro): the waiting server record is made as soon as the empty client arrives, not at the
      // end of the process (Astro exits with `process.exit`), and from the ids read when the server wrote.
      const register = registered();
      await run(server, 'server', register);
      expect(register).not.toHaveBeenCalled();
      await run(client, 'client', register);
      expect(register).toHaveBeenCalledTimes(1);
      const collect = register.mock.calls[0]?.[0] as { collectDebugIds: () => Promise<string[]> };
      expect(await collect.collectDebugIds()).toEqual(['11111111-1111-4111-8111-111111111111']);
      await flushPendingRegistrations();
      expect(register).toHaveBeenCalledTimes(1);

      // client first: nothing better is waiting, so the empty client registers itself and a later server is dropped
      resetBuildLineupsForTests();
      const again = registered();
      await run(client, 'client', again);
      await run(server, 'server', again);
      await flushPendingRegistrations();
      expect(again).toHaveBeenCalledTimes(1);
      expect(again.mock.calls[0]?.[0]).toMatchObject({ outDir: client });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('Astro without islands: prerender, ssr, then an empty client registers the ssr output (the prerender directory is deleted later)', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-astro-')));
    try {
      const out = (name: string, id: string | undefined): string => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.js'), `x;\n${id === undefined ? '' : `//# debugId=${id}\n`}`);
        return dir;
      };
      const prerender = out('prerender', '55555555-5555-4555-8555-555555555555');
      const ssr = out('ssr', '66666666-6666-4666-8666-666666666666');
      const client = out('client', undefined);
      const register = registered();
      await run(prerender, 'server', register);
      await run(ssr, 'server', register);
      await run(client, 'client', register);
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0]?.[0]).toMatchObject({ outDir: ssr });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a server output from a named environment (Astro ssr / prerender) is a record of its own: the last one with ids is held', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-named-')));
    try {
      const out = (name: string, id: string): string => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.js'), `x;\n//# debugId=${id}\n`);
        return dir;
      };
      const prerender = out('prerender', '99999999-9999-4999-8999-999999999991');
      const ssr = out('ssr', '99999999-9999-4999-8999-999999999992');
      const register = registered();
      await run(prerender, 'server', register);
      await runPluginUpload(resolved, ssr, {
        uploadSourcemaps: upload as never,
        registerJsBuild: register as never,
        role: 'server',
        owner: { name: 'ssr' },
        ...noVcs,
      });
      await flushPendingRegistrations();
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0]?.[0]).toMatchObject({ outDir: ssr });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a secondary client environment (SvelteKit service worker with csr = false) registers the waiting server output, not itself', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-sw2-')));
    try {
      const out = (name: string, id: string): string => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'a.js'), `x;\n//# debugId=${id}\n`);
        return dir;
      };
      const server = out('server', '77777777-7777-4777-8777-777777777777');
      const worker = out('worker', '88888888-8888-4888-8888-888888888888');
      const register = registered();
      await run(server, 'server', register);
      await runPluginUpload(resolved, worker, {
        uploadSourcemaps: upload as never,
        registerJsBuild: register as never,
        role: 'client',
        owner: { name: 'serviceWorker' },
        ...noVcs,
      });
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0]?.[0]).toMatchObject({ outDir: server });
      // the default client environment IS a record of its own
      resetBuildLineupsForTests();
      const again = registered();
      await run(server, 'server', again);
      await runPluginUpload(resolved, worker, {
        uploadSourcemaps: upload as never,
        registerJsBuild: again as never,
        role: 'client',
        owner: { name: 'client' },
        ...noVcs,
      });
      expect(again).toHaveBeenCalledTimes(1);
      expect(again.mock.calls[0]?.[0]).toMatchObject({ outDir: worker });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a second client output of one release (SvelteKit service worker, same directory) registers nothing more', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-lineup-sw-')));
    try {
      writeFileSync(join(root, 'package.json'), '{"name":"p"}');
      writeFileSync(join(root, 'a.js'), 'x;\n//# debugId=44444444-4444-4444-8444-444444444444\n');
      const register = registered();
      await run(root, 'client', register);
      const second = await run(root, 'client', register);
      expect(register).toHaveBeenCalledTimes(1);
      expect(second?.build).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['token', { appToken: 'other' }],
    ['endpoint', { endpoint: 'http://other.example' }],
    ['build', { appBuild: '8' }],
    ['version', { appVersion: '9.9.9' }],
  ])('a different %s is another lineup', async (_name, change) => {
    const other = resolvePluginOptions(
      { appToken: 'tok', appVersion: '1.0.0', appBuild: '7', registerBuild: 'always', ...change },
      {},
    );
    const register = registered();
    await run('c', 'client', register);
    await runPluginUpload(other, 's', {
      uploadSourcemaps: upload as never,
      registerJsBuild: register as never,
      role: 'server',
      ...noVcs,
    });
    await flushPendingRegistrations();
    expect(register).toHaveBeenCalledTimes(2);
  });

  it('a different configuration (Vite mode) is another lineup', async () => {
    const register = registered();
    await runPluginUpload(resolved, 'c', {
      uploadSourcemaps: upload as never,
      registerJsBuild: register as never,
      role: 'client',
      bundler: { configuration: 'production' },
      ...noVcs,
    });
    await runPluginUpload(resolved, 's', {
      uploadSourcemaps: upload as never,
      registerJsBuild: register as never,
      role: 'server',
      bundler: { configuration: 'staging' },
      ...noVcs,
    });
    await flushPendingRegistrations();
    expect(register).toHaveBeenCalledTimes(2);
  });

  it('keeps releases apart: another version is another lineup', async () => {
    const other = resolvePluginOptions(
      { appToken: 'tok', appVersion: '2.0.0', appBuild: '7', registerBuild: 'always' },
      {},
    );
    const register = registered();
    await run('v1-client', 'client', register);
    await runPluginUpload(other, 'v2-server', {
      uploadSourcemaps: upload as never,
      registerJsBuild: register as never,
      role: 'server',
      ...noVcs,
    });
    await flushPendingRegistrations();
    expect(register).toHaveBeenCalledTimes(2);
  });
});

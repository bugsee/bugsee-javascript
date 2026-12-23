import { describe, expect, it, vi } from 'vitest';
import {
  applyDebugIds,
  attachDebugIds,
  buildDebugIdMap,
  debugIdsForFiles,
  readDebugIds,
  runtimeMapsStacks,
  setDebugIdRegistrationVerifier,
} from './debug-id';
import { parseLocation, parseV8Stack, type StackFrame, setStackAppRoot } from './stack';

// A V8 `Error().stack` whose TOP frame is the bundle's own file (what the injected stub captures).
const bundleStack = (file: string) =>
  `Error\n    at <anonymous> (${file}:1:234)\n    at ${file}:1:250`;

describe('readDebugIds', () => {
  it('reads `_bugseeDebugIds` from a global object', () => {
    expect(readDebugIds({ _bugseeDebugIds: { s: 'id' } })).toEqual({ s: 'id' });
  });

  it('returns {} when the global has no _bugseeDebugIds', () => {
    expect(readDebugIds({})).toEqual({});
  });

  it('returns {} for a non-object / null global', () => {
    expect(readDebugIds(null)).toEqual({});
    expect(readDebugIds(42)).toEqual({});
  });

  it('returns {} when _bugseeDebugIds is not a (non-null) object', () => {
    expect(readDebugIds({ _bugseeDebugIds: 'nope' })).toEqual({});
    expect(readDebugIds({ _bugseeDebugIds: null })).toEqual({});
  });
});

describe('buildDebugIdMap', () => {
  it("maps each stack's TOP-frame file to its debug-ID (ignoring lower frames)", () => {
    // The top frame is the bundle that registered; a lower frame is a different file and must NOT be keyed.
    const stack =
      'Error\n    at reg (https://cdn/app.js:1:5)\n    at load (https://cdn/runtime.js:2:9)';
    const map = buildDebugIdMap(
      { [stack]: 'app-id', [bundleStack('https://cdn/vendor.js')]: 'vendor-id' },
      parseV8Stack,
    );
    expect(map.get('https://cdn/app.js')).toBe('app-id'); // top frame
    expect(map.get('https://cdn/runtime.js')).toBeUndefined(); // a lower frame is not the bundle
    expect(map.get('https://cdn/vendor.js')).toBe('vendor-id');
  });

  it('registers the SANITIZED file of a webpack:// / file:// bundle, the key a crash frame carries (#650)', () => {
    const map = buildDebugIdMap(
      {
        [bundleStack('webpack://app/./src/x.js?token=abc')]: 'w-id',
        [bundleStack('file:///app/x.mjs?token=abc')]: 'f-id',
      },
      parseV8Stack,
    );
    const [wFrame] = parseV8Stack('    at f (webpack://app/./src/x.js?token=abc:3:7)');
    const [fFrame] = parseV8Stack('    at f (file:///app/x.mjs?token=abc:3:7)');
    expect(map.get(wFrame?.file as string)).toBe('w-id');
    expect(map.get(fFrame?.file as string)).toBe('f-id');
    expect([...map.keys()].join('\n')).not.toContain('abc');
  });

  it('never keys a data: script: every one is redacted to one file, so no id may join on it (#654)', () => {
    const accept = vi.fn(() => true);
    const map = buildDebugIdMap(
      {
        [bundleStack('data:text/javascript,one()')]: 'd1',
        [bundleStack('data:text/javascript,two()')]: 'd2',
        [`Error\n    at eval (eval at f (data:text/javascript,three():1:2), <anonymous>:3:4)`]:
          'd3',
        [bundleStack('https://cdn/app.js')]: 'app',
      },
      parseV8Stack,
      accept,
    );
    expect([...map.entries()]).toEqual([['https://cdn/app.js', 'app']]);
    expect(accept).toHaveBeenCalledTimes(1);
    const [frame] = parseV8Stack('    at f (data:text/javascript,two():1:1)');
    attachDebugIds([frame as StackFrame], map);
    expect(frame?.debugId).toBeUndefined();
  });

  it('skips a stack with no parseable frame', () => {
    const map = buildDebugIdMap({ 'no frames here': 'x' }, parseV8Stack);
    expect(map.size).toBe(0);
  });

  it('omits a file that two registrations give DIFFERENT ids (two urls that scrub to one key): a missing join beats a wrong one', () => {
    const map = buildDebugIdMap(
      {
        [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
        [bundleStack('https://cdn/a.js?token=B')]: 'id-B',
        [bundleStack('https://cdn/ok.js')]: 'id-ok',
      },
      parseV8Stack,
    );
    expect(map.has('https://cdn/a.js?token=%3Credacted%3E')).toBe(false);
    expect(map.get('https://cdn/ok.js')).toBe('id-ok');
    expect(map.size).toBe(1);
  });

  it('a non-string value for a file is no id: it neither wins nor cancels a valid one', () => {
    const map = buildDebugIdMap(
      {
        [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
        [bundleStack('https://cdn/a.js?token=B')]: 42 as unknown as string,
      },
      parseV8Stack,
    );
    expect(map.get('https://cdn/a.js?token=%3Credacted%3E')).toBe('id-A');
  });

  it('reports the omitted files through the optional conflicts set', () => {
    const conflicts = new Set<string>();
    buildDebugIdMap(
      {
        [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
        [bundleStack('https://cdn/a.js?token=B')]: 'id-B',
        [bundleStack('https://cdn/ok.js')]: 'id-ok',
      },
      parseV8Stack,
      undefined,
      conflicts,
    );
    expect([...conflicts]).toEqual(['https://cdn/a.js?token=%3Credacted%3E']);
  });

  it('keeps a file that two registrations agree on', () => {
    const map = buildDebugIdMap(
      {
        [bundleStack('https://cdn/a.js?token=A')]: 'same',
        [bundleStack('https://cdn/a.js?token=B')]: 'same',
      },
      parseV8Stack,
    );
    expect(map.get('https://cdn/a.js?token=%3Credacted%3E')).toBe('same');
  });

  it('a conflict stays omitted whatever the registration order, and a rejected registration takes no part in it', () => {
    const regs = {
      [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
      [bundleStack('https://cdn/a.js?token=B')]: 'id-B',
      [bundleStack('https://cdn/a.js?token=C')]: 'id-C',
    };
    expect(buildDebugIdMap(regs, parseV8Stack).size).toBe(0);
    // the verifier rejects B and C: only A remains, so there is no conflict
    const map = buildDebugIdMap(regs, parseV8Stack, (_f, id) => id === 'id-A');
    expect(map.get('https://cdn/a.js?token=%3Credacted%3E')).toBe('id-A');
  });
});

describe('attachDebugIds', () => {
  it('stamps debugId onto frames whose file is in the map', () => {
    const frames: StackFrame[] = [
      { file: 'https://cdn/app.js', line: 5, column: 1 },
      { file: 'https://cdn/other.js', line: 2, column: 2 },
    ];
    attachDebugIds(frames, new Map([['https://cdn/app.js', 'app-id']]));
    expect(frames[0]?.debugId).toBe('app-id');
    expect(frames[1]?.debugId).toBeUndefined(); // no match → untouched
  });

  it('leaves frames without a file untouched', () => {
    const frames: StackFrame[] = [{ function: 'anon' }];
    attachDebugIds(frames, new Map([['x', 'id']]));
    expect(frames[0]?.debugId).toBeUndefined();
  });
});

describe('applyDebugIds', () => {
  it('end-to-end: reads the global stub, builds the map, and stamps matching frames', () => {
    const frames: StackFrame[] = [{ file: 'https://cdn/app.js', line: 1, column: 1 }];
    applyDebugIds(frames, {
      globalObject: { _bugseeDebugIds: { [bundleStack('https://cdn/app.js')]: 'app-id' } },
      parseStack: parseV8Stack,
    });
    expect(frames[0]?.debugId).toBe('app-id');
  });

  it('the crash-frame path never stamps an id for a file two registrations disagree on', () => {
    const frames: StackFrame[] = [
      { file: 'https://cdn/a.js?token=%3Credacted%3E', line: 1, column: 1 },
      { file: 'https://cdn/ok.js', line: 1, column: 1 },
    ];
    applyDebugIds(frames, {
      globalObject: {
        _bugseeDebugIds: {
          [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
          [bundleStack('https://cdn/a.js?token=B')]: 'id-B',
          [bundleStack('https://cdn/ok.js')]: 'id-ok',
        },
      },
      parseStack: parseV8Stack,
    });
    expect(frames[0]?.debugId).toBeUndefined();
    expect(frames[1]?.debugId).toBe('id-ok');
  });

  it('is a no-op when there is no _bugseeDebugIds (no plugin ran)', () => {
    const frames: StackFrame[] = [{ file: 'https://cdn/app.js' }];
    applyDebugIds(frames, { globalObject: {}, parseStack: parseV8Stack });
    expect(frames[0]?.debugId).toBeUndefined();
  });

  it('defaults to globalThis + parseV8Stack when no options are given', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { [bundleStack('/abs/app.js')]: 'g-id' };
    try {
      const frames: StackFrame[] = [{ file: '/abs/app.js' }];
      applyDebugIds(frames);
      expect(frames[0]?.debugId).toBe('g-id');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });
});

describe('runtimeMapsStacks', () => {
  it('is true only when the runtime reports `process.sourceMapsEnabled === true`', () => {
    expect(runtimeMapsStacks({ sourceMapsEnabled: true })).toBe(true);
    expect(runtimeMapsStacks({ sourceMapsEnabled: false })).toBe(false);
    expect(runtimeMapsStacks({})).toBe(false); // Bun / browser polyfills: property absent
    expect(runtimeMapsStacks({ sourceMapsEnabled: 'yes' })).toBe(false);
  });

  it('falls back to the launch flags where `sourceMapsEnabled` does not exist (Node < 18.19 / 20.7)', () => {
    expect(runtimeMapsStacks({ execArgv: ['--no-warnings', '--enable-source-maps'] })).toBe(true);
    expect(
      runtimeMapsStacks({ env: { NODE_OPTIONS: '--max-old-space-size=4 --enable-source-maps' } }),
    ).toBe(true);
    expect(runtimeMapsStacks({ execArgv: ['--no-warnings'], env: { NODE_OPTIONS: '--x' } })).toBe(
      false,
    );
    expect(
      runtimeMapsStacks({ env: { NODE_OPTIONS: '--enable-source-maps-extra --enable' } }),
    ).toBe(false);
    expect(runtimeMapsStacks({ execArgv: 'nope', env: null })).toBe(false);
    expect(runtimeMapsStacks({ env: { NODE_OPTIONS: 7 } })).toBe(false);
    // an explicit answer always wins over the launch flags (setSourceMapsEnabled(false) after start)
    expect(
      runtimeMapsStacks({ sourceMapsEnabled: false, execArgv: ['--enable-source-maps'] }),
    ).toBe(false);
  });

  it('reads NODE_OPTIONS like Node: whitespace-separated tokens, DOUBLE quotes only (single quotes are not stripped)', () => {
    const opts = (NODE_OPTIONS: string) => runtimeMapsStacks({ env: { NODE_OPTIONS } });
    expect(opts('--x\t--enable-source-maps')).toBe(true);
    expect(opts('--x   --enable-source-maps')).toBe(true);
    expect(opts('"--enable-source-maps"')).toBe(true);
    expect(opts("--x '--enable-source-maps'")).toBe(false);
    expect(opts('"--enable-source-maps-extra"')).toBe(false);
  });

  it('recognizes the `=true` form of the flag, and not `=false`/`=0`, in execArgv and NODE_OPTIONS', () => {
    expect(runtimeMapsStacks({ execArgv: ['--enable-source-maps=true'] })).toBe(true);
    expect(runtimeMapsStacks({ env: { NODE_OPTIONS: '--enable-source-maps=true' } })).toBe(true);
    expect(runtimeMapsStacks({ env: { NODE_OPTIONS: '"--enable-source-maps=1"' } })).toBe(true);
    expect(runtimeMapsStacks({ execArgv: ['--enable-source-maps=false'] })).toBe(false);
    expect(runtimeMapsStacks({ env: { NODE_OPTIONS: '--enable-source-maps=0' } })).toBe(false);
    expect(runtimeMapsStacks({ env: { NODE_OPTIONS: '--enable-source-maps=maybe' } })).toBe(false);
  });

  it('never throws: a hostile process object answers false', () => {
    const hostile = {
      get sourceMapsEnabled(): never {
        throw new Error('getter');
      },
    };
    expect(runtimeMapsStacks(hostile)).toBe(false);
    const envThrows = {
      get env(): never {
        throw new Error('env getter');
      },
    };
    expect(runtimeMapsStacks(envThrows)).toBe(false);
  });

  it('is false without a process object (browsers, workers, edge)', () => {
    expect(runtimeMapsStacks(undefined)).toBe(false);
    expect(runtimeMapsStacks(null)).toBe(false);
    expect(runtimeMapsStacks(1)).toBe(false);
  });

  it('defaults to the live `globalThis.process`', () => {
    const g = globalThis as unknown as { process?: { sourceMapsEnabled?: boolean } };
    const real = g.process;
    try {
      g.process = { sourceMapsEnabled: true };
      expect(runtimeMapsStacks()).toBe(true);
      g.process = {};
      expect(runtimeMapsStacks()).toBe(false);
      g.process = undefined;
      expect(runtimeMapsStacks()).toBe(false);
    } finally {
      g.process = real;
    }
  });
});

describe('buildDebugIdMap with an accept predicate', () => {
  it('keeps only registrations the predicate accepts, passing (top-frame file, debugId)', () => {
    const seen: [string, string][] = [];
    const map = buildDebugIdMap(
      {
        [bundleStack('/app/src/main.js')]: 'mapped-id',
        [bundleStack('/app/dist/app.js')]: 'real-id',
      },
      parseV8Stack,
      (file, id) => {
        seen.push([file, id]);
        return file.includes('dist');
      },
    );
    expect([...map]).toEqual([['/app/dist/app.js', 'real-id']]);
    expect(seen).toEqual([
      ['/app/src/main.js', 'mapped-id'],
      ['/app/dist/app.js', 'real-id'],
    ]);
  });
});

describe('buildDebugIdMap with a throwing predicate', () => {
  it('treats a throw as a rejection of that registration only', () => {
    const map = buildDebugIdMap(
      {
        [bundleStack('/app/dist/bad.js')]: 'bad-id',
        [bundleStack('/app/dist/good.js')]: 'good-id',
      },
      parseV8Stack,
      (file) => {
        if (file.includes('bad')) throw new Error('verifier blew up');
        return true;
      },
    );
    expect([...map]).toEqual([['/app/dist/good.js', 'good-id']]);
  });
});

describe('applyDebugIds under runtime source-map support (#185)', () => {
  // With `node --enable-source-maps` AND a map on disk, the registration key's top frame is mapped to an
  // ORIGINAL file (`src/main.js`). Joining on it stamps the bundle's id onto already-mapped frames -> the
  // backend remaps them again -> a wrong line. Without the map on disk (the plugin default: maps are deleted
  // after upload) nothing is mapped and the plain join is correct. So the guard is PER REGISTRATION.
  const registry = {
    [bundleStack('/app/src/main.js')]: 'mapped-id', // registered under a mapping runtime
    [bundleStack('/app/dist/other.js')]: 'other-id', // a bundle whose map is absent
  };
  const verify = (file: string, id: string): boolean =>
    file === '/app/dist/other.js' && id === 'other-id';
  const frames = (): StackFrame[] => [
    { file: '/app/src/main.js', line: 3, column: 3 },
    { file: '/app/dist/other.js', line: 1, column: 9 },
  ];

  it('while the runtime maps stacks, drops registrations the verifier rejects and keeps verified ones', () => {
    const f = frames();
    applyDebugIds(f, {
      globalObject: { _bugseeDebugIds: registry },
      parseStack: parseV8Stack,
      runtimeMapsStacks: true,
      verifyRegistration: verify,
    });
    expect(f[0]?.debugId).toBeUndefined();
    expect(f[1]?.debugId).toBe('other-id');
  });

  it('does not consult the verifier when the runtime does not map stacks', () => {
    const f = frames();
    applyDebugIds(f, {
      globalObject: { _bugseeDebugIds: registry },
      parseStack: parseV8Stack,
      runtimeMapsStacks: false,
      verifyRegistration: () => false,
    });
    expect(f.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
  });

  it('keeps every registration when mapping is on but no verifier exists (browser / Electron renderer)', () => {
    const f = frames();
    applyDebugIds(f, {
      globalObject: { _bugseeDebugIds: registry },
      parseStack: parseV8Stack,
      runtimeMapsStacks: true,
    });
    expect(f.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
  });

  it('with no verifier at all, never even probes the runtime (identical to the pre-#185 path)', () => {
    const g = globalThis as unknown as {
      process?: unknown;
      _bugseeDebugIds?: Record<string, string>;
    };
    const real = g.process;
    const prev = g._bugseeDebugIds;
    let probed = 0;
    g._bugseeDebugIds = registry;
    g.process = {
      get sourceMapsEnabled(): boolean {
        probed++;
        return true;
      },
    };
    try {
      const f = frames();
      applyDebugIds(f);
      expect(f.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
      expect(probed).toBe(0);
    } finally {
      g.process = real;
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  // `@bugsee/node` installs it, and the copy of core that applies debug ids may be another (ESM and CJS builds, an inlined copy).
  it('one verifier for every copy of core: installed through one module copy, used (and removed) through another', async () => {
    const g = globalThis as unknown as {
      process?: { sourceMapsEnabled?: boolean };
      _bugseeDebugIds?: Record<string, string>;
    };
    const real = g.process;
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = registry;
    g.process = { sourceMapsEnabled: true };
    vi.resetModules();
    const copy = await import('./debug-id');
    expect(copy.setDebugIdRegistrationVerifier).not.toBe(setDebugIdRegistrationVerifier);
    try {
      copy.setDebugIdRegistrationVerifier(verify);
      const mapped = frames();
      applyDebugIds(mapped);
      expect(mapped.map((x) => x.debugId)).toEqual([undefined, 'other-id']);
      setDebugIdRegistrationVerifier(undefined);
      const plain = frames();
      copy.applyDebugIds(plain);
      expect(plain.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
    } finally {
      setDebugIdRegistrationVerifier(undefined);
      g.process = real;
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  it('uses the installed process-wide verifier by default, and the live process probe', () => {
    const g = globalThis as unknown as {
      process?: { sourceMapsEnabled?: boolean };
      _bugseeDebugIds?: Record<string, string>;
    };
    const real = g.process;
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = registry;
    setDebugIdRegistrationVerifier(verify);
    try {
      g.process = { sourceMapsEnabled: true };
      const mapped = frames();
      applyDebugIds(mapped);
      expect(mapped.map((x) => x.debugId)).toEqual([undefined, 'other-id']);
      g.process = { sourceMapsEnabled: false };
      const plain = frames();
      applyDebugIds(plain);
      expect(plain.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
      setDebugIdRegistrationVerifier(undefined);
      g.process = { sourceMapsEnabled: true };
      const none = frames();
      applyDebugIds(none);
      expect(none.map((x) => x.debugId)).toEqual(['mapped-id', 'other-id']);
    } finally {
      setDebugIdRegistrationVerifier(undefined);
      g.process = real;
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });
});

describe('debugIdsForFiles (the profile.json join map)', () => {
  const registry = {
    [bundleStack('https://cdn/app.js?v=2')]: 'app-id',
    [bundleStack('https://cdn/vendor.js')]: 'vendor-id',
    [bundleStack('https://cdn/unused.js')]: 'unused-id',
  };
  const options = { globalObject: { _bugseeDebugIds: registry }, parseStack: parseV8Stack };

  it('answers null for an asked file whose registrations conflict, so a caller can tell "conflicted" from "unregistered"', () => {
    const globalObject = {
      _bugseeDebugIds: {
        [bundleStack('https://cdn/a.js?token=A')]: 'id-A',
        [bundleStack('https://cdn/a.js?token=B')]: 'id-B',
        [bundleStack('https://cdn/ok.js')]: 'id-ok',
      },
    };
    const files = [
      'https://cdn/a.js?token=%3Credacted%3E',
      'https://cdn/ok.js',
      'https://cdn/none.js',
    ];
    expect(debugIdsForFiles(files, { globalObject, parseStack: parseV8Stack })).toEqual({
      'https://cdn/a.js?token=%3Credacted%3E': null,
      'https://cdn/ok.js': 'id-ok',
    });
    // nothing but a conflict is still an answer (not `undefined`)
    expect(
      debugIdsForFiles([files[0] as string], { globalObject, parseStack: parseV8Stack }),
    ).toEqual({ 'https://cdn/a.js?token=%3Credacted%3E': null });
  });

  it('keys by the exact file string, only for files asked about, deduplicated', () => {
    const ids = debugIdsForFiles(
      [
        'https://cdn/app.js?v=2',
        'https://cdn/vendor.js',
        'https://cdn/app.js?v=2',
        'https://cdn/other.js',
      ],
      options,
    );
    expect(ids).toEqual({
      'https://cdn/app.js?v=2': 'app-id',
      'https://cdn/vendor.js': 'vendor-id',
    });
  });

  it('matches by exact string equality: a different query is a different file', () => {
    expect(
      debugIdsForFiles(['https://cdn/app.js?v=3', 'https://cdn/app.js'], options),
    ).toBeUndefined();
  });

  it("keeps the caller's key as given (no case folding)", () => {
    const ids = debugIdsForFiles(['https://CDN/App.js'], {
      globalObject: { _bugseeDebugIds: { [bundleStack('https://CDN/App.js')]: 'case-id' } },
      parseStack: parseV8Stack,
    });
    expect(ids).toEqual({ 'https://CDN/App.js': 'case-id' });
  });

  it('is undefined (never {}) when no file has an id, and when no build injected ids', () => {
    expect(debugIdsForFiles(['https://cdn/other.js'], options)).toBeUndefined();
    expect(debugIdsForFiles([], options)).toBeUndefined();
    expect(
      debugIdsForFiles(['x', 'https://cdn/app.js'], { globalObject: {}, parseStack: parseV8Stack }),
    ).toBeUndefined();
  });

  it('ignores a registration whose id is not a string (the global is page-writable)', () => {
    const ids = debugIdsForFiles(['https://cdn/n.js', 'https://cdn/o.js', 'https://cdn/ok.js'], {
      globalObject: {
        _bugseeDebugIds: {
          [bundleStack('https://cdn/n.js')]: 42,
          [bundleStack('https://cdn/o.js')]: { x: 1 },
          [bundleStack('https://cdn/ok.js')]: 'ok-id',
        },
      },
      parseStack: parseV8Stack,
    });
    expect(ids).toEqual({ 'https://cdn/ok.js': 'ok-id' });
  });

  it('keeps a file named __proto__ as an own key', () => {
    const ids = debugIdsForFiles(['__proto__'], {
      globalObject: { _bugseeDebugIds: { [bundleStack('__proto__')]: 'p-id' } },
      parseStack: parseV8Stack,
    });
    expect(Object.keys(ids ?? {})).toEqual(['__proto__']);
  });

  it('applies the registration verifier exactly as the crash-frame stamp does', () => {
    const verified = debugIdsForFiles(['https://cdn/app.js?v=2', 'https://cdn/vendor.js'], {
      ...options,
      runtimeMapsStacks: true,
      verifyRegistration: (file) => file === 'https://cdn/vendor.js',
    });
    expect(verified).toEqual({ 'https://cdn/vendor.js': 'vendor-id' });
  });

  it('defaults to globalThis and parseV8Stack', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { [bundleStack('/abs/app.js')]: 'g-id' };
    try {
      expect(debugIdsForFiles(['/abs/app.js'])).toEqual({ '/abs/app.js': 'g-id' });
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });
});

describe('Windows ES module registrations (#657)', () => {
  it('the crash file, the buildDebugIdMap key and a profile-style url are one string', () => {
    setStackAppRoot('C:\\Users\\alice\\app');
    try {
      const registered = bundleStack('file:///C:/Users/alice/app/dist/main.mjs');
      const map = buildDebugIdMap({ [registered]: 'id-win' }, parseV8Stack);
      const crash = parseV8Stack('Error\n    at f (file:///C:/Users/alice/app/dist/main.mjs:9:9)');
      const frames = crash.map((f) => ({ ...f }));
      attachDebugIds(frames, map);
      expect(crash[0]?.file).toBe('./dist/main.mjs');
      expect([...map.keys()]).toEqual(['./dist/main.mjs']);
      expect(parseLocation('file:///C:/Users/alice/app/dist/main.mjs').file).toBe(crash[0]?.file);
      expect(frames[0]?.debugId).toBe('id-win');
    } finally {
      setStackAppRoot(undefined);
    }
  });
});

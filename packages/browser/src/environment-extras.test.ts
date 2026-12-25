import { describe, expect, it, vi } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import {
  architectureOf,
  collectAsyncEnvironment,
  type NavigatorLike,
  preciseBrowserVersion,
  preciseOsVersion,
  readNavigatorHints,
  WEB_PERMISSIONS,
} from './environment-extras';

describe('architectureOf — spelled the way symbol files spell it', () => {
  it.each([
    ['arm', '64', 'arm64'],
    ['x86', '64', 'x86_64'],
    ['arm', '32', 'arm'],
    ['x86', '32', 'x86'],
    ['arm', undefined, 'arm'],
    ['x86', undefined, 'x86'],
  ])('%s + %s bit is %s', (arch, bitness, expected) => {
    expect(architectureOf(arch, bitness)).toBe(expected);
  });

  it('says nothing for an architecture it does not recognise or an absent one', () => {
    expect(architectureOf('riscv', '64')).toBeUndefined();
    expect(architectureOf('', '64')).toBeUndefined();
    expect(architectureOf(undefined, '64')).toBeUndefined();
  });
});

describe('preciseOsVersion — the frozen user agent is not the OS version', () => {
  it('uses the UA-CH platform version where there is one', () => {
    expect(preciseOsVersion('macos', '26.6.2', '10.15.7')).toBe('26.6.2');
    expect(preciseOsVersion('android', '14.0.0', '14')).toBe('14');
  });

  it('trims trailing .0 segments so it reads like the user-agent parse (one string per OS version)', () => {
    expect(preciseOsVersion('android', '14.0.0', '14')).toBe('14');
    expect(preciseOsVersion('ios', '17.4.0', '17.4')).toBe('17.4');
    expect(preciseOsVersion('macos', '26.0.0', '10.15.7')).toBe('26');
    expect(preciseOsVersion('macos', '15.0.1', '10.15.7')).toBe('15.0.1');
    expect(preciseOsVersion('macos', '0.0.0', '10.15.7')).toBe('0');
  });

  it('reads Windows 11 from a UA-CH major of 13 or more, because its NT version still says 10', () => {
    expect(preciseOsVersion('windows', '15.0.0', '10')).toBe('11');
    expect(preciseOsVersion('windows', '13.0.0', '10')).toBe('11');
    expect(preciseOsVersion('windows', '10.0.0', '10')).toBe('10');
    expect(preciseOsVersion('windows', '12.0.0', '10')).toBe('10');
    expect(preciseOsVersion('windows', '11.0.0', '10')).toBe('10');
    expect(preciseOsVersion('windows', '0.3.0', '8.1')).toBe('8.1');
  });

  it('keeps the parsed version when UA-CH gives none (Linux returns an empty string)', () => {
    expect(preciseOsVersion('linux', '', '6.1')).toBe('6.1');
    expect(preciseOsVersion('macos', undefined, '10.15.7')).toBe('10.15.7');
    expect(preciseOsVersion('windows', 'abc', '10')).toBe('10');
  });
});

describe('preciseBrowserVersion', () => {
  const list = [
    { brand: 'Not A;Brand', version: '99.0.0.0' },
    { brand: 'Chromium', version: '156.0.8078.4' },
    { brand: 'Google Chrome', version: '156.0.8078.4-chrome' },
  ];

  it("prefers the browser's own brand over Chromium and the GREASE entry", () => {
    expect(preciseBrowserVersion('Chrome', list)).toBe('156.0.8078.4-chrome');
    expect(
      preciseBrowserVersion('Edge', [
        { brand: 'Chromium', version: '1.2.3.4' },
        { brand: 'Microsoft Edge', version: '5.6.7.8' },
      ]),
    ).toBe('5.6.7.8');
  });

  it('falls back to the Chromium entry, and to nothing', () => {
    expect(preciseBrowserVersion('Brave', list)).toBe('156.0.8078.4');
    expect(preciseBrowserVersion('Chrome', [{ brand: 'Not A;Brand', version: '99' }])).toBe(
      undefined,
    );
    expect(preciseBrowserVersion('Chrome', undefined)).toBeUndefined();
    expect(preciseBrowserVersion('Chrome', [])).toBeUndefined();
  });

  it('ignores an entry with no usable version', () => {
    expect(preciseBrowserVersion('Chrome', [{ brand: 'Google Chrome', version: '' }])).toBe(
      undefined,
    );
  });

  it('never takes the GREASE entry for an unidentified browser, and falls back to Chromium for it', () => {
    const grease = { brand: 'Not A;Brand', version: '99.0.0.0' };
    expect(preciseBrowserVersion('', [grease])).toBeUndefined();
    expect(preciseBrowserVersion('', [grease, { brand: 'Chromium', version: '156.0.1.2' }])).toBe(
      '156.0.1.2',
    );
  });

  it('does not stamp a Chromium version on a browser the user agent says is Firefox or Safari', () => {
    const list = [{ brand: 'Chromium', version: '156.0.1.2' }];
    expect(preciseBrowserVersion('Firefox', list)).toBeUndefined();
    expect(preciseBrowserVersion('Safari', list)).toBeUndefined();
  });

  it('matches the brand regardless of case', () => {
    expect(preciseBrowserVersion('chrome', [{ brand: 'GOOGLE CHROME', version: '5.6.7.8' }])).toBe(
      '5.6.7.8',
    );
  });
});

describe('readNavigatorHints', () => {
  it('reads every hint it can from navigator and the window', () => {
    const nav: NavigatorLike = {
      languages: ['en-US', 'en'],
      webdriver: true,
      cookieEnabled: false,
      maxTouchPoints: 5,
      standalone: true,
    };
    expect(readNavigatorHints(nav, { isSecureContext: true })).toEqual({
      languages: ['en-US', 'en'],
      webdriver: true,
      cookiesEnabled: false,
      secureContext: true,
      standalone: true,
      maxTouchPoints: 5,
    });
  });

  it('omits what the browser does not expose, and keeps real false and 0 values', () => {
    expect(readNavigatorHints({}, {})).toEqual({});
    expect(
      readNavigatorHints({ webdriver: false, maxTouchPoints: 0 }, { isSecureContext: false }),
    ).toEqual({ webdriver: false, maxTouchPoints: 0, secureContext: false });
  });

  it('keeps only string languages, and drops an empty list', () => {
    expect(readNavigatorHints({ languages: ['fr', 3 as unknown as string] }, {}).languages).toEqual(
      ['fr'],
    );
    expect(readNavigatorHints({ languages: [] }, {}).languages).toBeUndefined();
  });

  it('prefers navigator.standalone over the display-mode media query, and survives it throwing', () => {
    const matchMedia = () => ({ matches: true });
    expect(readNavigatorHints({ standalone: false }, { matchMedia }).standalone).toBe(false);
    const hostile = {};
    Object.defineProperty(hostile, 'standalone', {
      get() {
        throw new Error('blocked');
      },
    });
    expect(readNavigatorHints(hostile, { matchMedia }).standalone).toBe(true);
  });

  it('keeps only boolean and number hints, and tolerates a non-array languages', () => {
    const nav = {
      webdriver: 'yes',
      cookieEnabled: 1,
      maxTouchPoints: '5',
      languages: 'en-US',
    } as unknown as NavigatorLike;
    expect(readNavigatorHints(nav, { isSecureContext: 'true' as unknown as boolean })).toEqual({});
  });

  it('detects the installed-PWA display mode on browsers without navigator.standalone', () => {
    const matchMedia = (query: string) => ({ matches: query === '(display-mode: standalone)' });
    expect(readNavigatorHints({}, { matchMedia }).standalone).toBe(true);
    expect(readNavigatorHints({}, { matchMedia: () => ({ matches: false }) }).standalone).toBe(
      false,
    );
  });

  it('survives hostile getters', () => {
    const nav = {};
    for (const key of ['languages', 'webdriver', 'cookieEnabled', 'maxTouchPoints']) {
      Object.defineProperty(nav, key, {
        get() {
          throw new Error('blocked');
        },
      });
    }
    const win = {
      get isSecureContext(): boolean {
        throw new Error('blocked');
      },
      matchMedia() {
        throw new Error('blocked');
      },
    };
    expect(readNavigatorHints(nav, win)).toEqual({});
  });
});

describe('collectAsyncEnvironment', () => {
  it('asks UA-CH for exactly the high-entropy hints and returns them', async () => {
    const getHighEntropyValues = vi.fn().mockResolvedValue({
      platformVersion: '26.6.2',
      architecture: 'arm',
      bitness: '64',
      model: '',
      formFactors: ['Desktop'],
      fullVersionList: [{ brand: 'Chromium', version: '156.0.8078.4' }],
    });
    const result = await collectAsyncEnvironment({ userAgentData: { getHighEntropyValues } });
    expect(getHighEntropyValues).toHaveBeenCalledWith([
      'platformVersion',
      'architecture',
      'bitness',
      'model',
      'formFactors',
      'fullVersionList',
    ]);
    expect(result.uaData).toEqual({
      platformVersion: '26.6.2',
      architecture: 'arm',
      bitness: '64',
      model: '',
      formFactors: ['Desktop'],
      fullVersionList: [{ brand: 'Chromium', version: '156.0.8078.4' }],
    });
  });

  it('omits UA-CH when it rejects, throws, or is absent', async () => {
    const rejecting = {
      userAgentData: { getHighEntropyValues: () => Promise.reject(new Error()) },
    };
    const throwing = {
      userAgentData: {
        getHighEntropyValues: () => {
          throw new Error('blocked');
        },
      },
    };
    expect((await collectAsyncEnvironment(rejecting)).uaData).toBeUndefined();
    expect((await collectAsyncEnvironment(throwing)).uaData).toBeUndefined();
    expect((await collectAsyncEnvironment({})).uaData).toBeUndefined();
  });

  it('snapshots permission states without prompting: granted is true, everything else false', async () => {
    const query = vi.fn(({ name }: { name: string }) => {
      if (name === 'geolocation') return Promise.resolve({ state: 'granted' });
      if (name === 'notifications') return Promise.resolve({ state: 'denied' });
      if (name === 'camera') return Promise.resolve({ state: 'prompt' });
      if (name === 'midi') return Promise.reject(new TypeError('unknown permission'));
      if (name === 'push') {
        throw new Error('blocked');
      }
      return Promise.resolve({ state: 'granted' });
    });
    const result = await collectAsyncEnvironment({ permissions: { query } }, undefined, {
      permissions: true,
    });
    expect(query).toHaveBeenCalledTimes(WEB_PERMISSIONS.length);
    // Chromium rejects a push query that does not say userVisibleOnly.
    expect(query).toHaveBeenCalledWith({ name: 'push', userVisibleOnly: true });
    expect(query).toHaveBeenCalledWith({ name: 'camera' });
    expect(result.permissions?.geolocation).toBe(true);
    expect(result.permissions?.notifications).toBe(false);
    expect(result.permissions?.camera).toBe(false);
    expect('midi' in (result.permissions ?? {})).toBe(false);
    expect('push' in (result.permissions ?? {})).toBe(false);
  });

  it('omits permissions when none could be read or the API is absent', async () => {
    const query = () => Promise.reject(new TypeError('nope'));
    expect(
      (await collectAsyncEnvironment({ permissions: { query } }, undefined, { permissions: true }))
        .permissions,
    ).toBeUndefined();
    expect((await collectAsyncEnvironment({})).permissions).toBeUndefined();
  });

  it('reads the GPU from the WebGPU adapter info', async () => {
    const requestAdapter = vi.fn().mockResolvedValue({
      info: { vendor: 'apple', architecture: 'metal-3', device: '', description: 'Apple M3' },
    });
    const result = await collectAsyncEnvironment({ gpu: { requestAdapter } }, undefined, {
      gpu: true,
    });
    expect(result.gpu).toEqual({ vendor: 'apple', renderer: 'Apple M3', architecture: 'metal-3' });
  });

  it('falls back to the older requestAdapterInfo(), and to the device name for the renderer', async () => {
    const adapter = {
      requestAdapterInfo: () => Promise.resolve({ vendor: 'nvidia', device: 'RTX 4090' }),
    };
    const result = await collectAsyncEnvironment(
      { gpu: { requestAdapter: () => Promise.resolve(adapter) } },
      undefined,
      { gpu: true },
    );
    expect(result.gpu).toEqual({ vendor: 'nvidia', renderer: 'RTX 4090' });
  });

  it('prefers the description over the device name for the renderer', async () => {
    const info = { vendor: 'nvidia', device: 'ad102', description: 'NVIDIA GeForce RTX 4090' };
    const result = await collectAsyncEnvironment(
      { gpu: { requestAdapter: () => Promise.resolve({ info }) } },
      undefined,
      { gpu: true },
    );
    expect(result.gpu?.renderer).toBe('NVIDIA GeForce RTX 4090');
  });

  it('omits the GPU when there is no adapter, no info, or it fails', async () => {
    const none = { gpu: { requestAdapter: () => Promise.resolve(null) } };
    const empty = { gpu: { requestAdapter: () => Promise.resolve({ info: {} }) } };
    const failing = { gpu: { requestAdapter: () => Promise.reject(new Error()) } };
    const noInfo = { gpu: { requestAdapter: () => Promise.resolve({}) } };
    expect((await collectAsyncEnvironment(none, undefined, { gpu: true })).gpu).toBeUndefined();
    expect((await collectAsyncEnvironment(empty, undefined, { gpu: true })).gpu).toBeUndefined();
    expect((await collectAsyncEnvironment(failing, undefined, { gpu: true })).gpu).toBeUndefined();
    expect((await collectAsyncEnvironment(noInfo, undefined, { gpu: true })).gpu).toBeUndefined();
    expect((await collectAsyncEnvironment({}, undefined, { gpu: true })).gpu).toBeUndefined();
  });

  it('gives up on a source that never answers, and still returns the others', async () => {
    const never = new Promise<never>(() => {});
    const result = await collectAsyncEnvironment(
      {
        userAgentData: { getHighEntropyValues: () => never },
        permissions: { query: () => never },
        gpu: { requestAdapter: () => Promise.resolve({ info: { vendor: 'intel' } }) },
      },
      20,
      { permissions: true, gpu: true },
    );
    expect(result.uaData).toBeUndefined();
    expect(result.permissions).toBeUndefined();
    expect(result.gpu).toEqual({ vendor: 'intel' });
  });

  it('reads neither permissions nor the GPU unless asked: the defaults are the safe side', async () => {
    const query = vi.fn(async () => ({ state: 'granted' }));
    const requestAdapter = vi.fn(async () => ({ info: { vendor: 'apple' } }));
    const result = await collectAsyncEnvironment({
      permissions: { query },
      gpu: { requestAdapter },
    });
    expect(query).not.toHaveBeenCalled();
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });

  it('calls the host methods on their own objects (a detached call throws "Illegal invocation" in a browser)', async () => {
    const userAgentData = {
      getHighEntropyValues(this: unknown) {
        if (this !== userAgentData) throw new TypeError('Illegal invocation');
        return Promise.resolve({ platformVersion: '1.2.3' });
      },
    };
    const permissions = {
      query(this: unknown) {
        if (this !== permissions) throw new TypeError('Illegal invocation');
        return Promise.resolve({ state: 'granted' });
      },
    };
    const gpu = {
      requestAdapter(this: unknown) {
        if (this !== gpu) throw new TypeError('Illegal invocation');
        return Promise.resolve({ info: { vendor: 'apple' } });
      },
    };
    const result = await collectAsyncEnvironment({ userAgentData, permissions, gpu }, undefined, {
      permissions: true,
      gpu: true,
    });
    expect(result.uaData?.platformVersion).toBe('1.2.3');
    expect(result.permissions?.camera).toBe(true);
    expect(result.gpu?.vendor).toBe('apple');
  });

  it('never throws on hostile getters: a throwing navigator.userAgentData / permissions / gpu resolves to nothing', async () => {
    const nav = {};
    for (const key of ['userAgentData', 'permissions', 'gpu']) {
      Object.defineProperty(nav, key, {
        get() {
          throw new Error('blocked');
        },
      });
    }
    await expect(
      collectAsyncEnvironment(nav, undefined, { permissions: true, gpu: true }),
    ).resolves.toEqual({});
  });

  it('gives up on a hung GPU adapter and on one hung permission, keeping the rest', async () => {
    const never = new Promise<never>(() => {});
    const gpuHung = await collectAsyncEnvironment({ gpu: { requestAdapter: () => never } }, 20, {
      gpu: true,
    });
    expect(gpuHung.gpu).toBeUndefined();
    const query = ({ name }: { name: string }) =>
      name === 'camera' ? never : Promise.resolve({ state: 'granted' });
    const some = await collectAsyncEnvironment({ permissions: { query } }, 20, {
      permissions: true,
    });
    expect('camera' in (some.permissions ?? {})).toBe(false);
    expect(some.permissions?.geolocation).toBe(true);
  });

  it('survives a source that resolves null or a primitive (a polyfill or extension), keeping the rest', async () => {
    const nav = {
      permissions: {
        query: async ({ name }: { name: string }) =>
          name === 'camera'
            ? (null as never)
            : name === 'midi'
              ? ('x' as never)
              : { state: 'granted' },
      },
      gpu: { requestAdapter: async () => ({ requestAdapterInfo: async () => null as never }) },
    };
    const result = await collectAsyncEnvironment(nav, undefined, { permissions: true, gpu: true });
    expect('camera' in (result.permissions ?? {})).toBe(false);
    expect('midi' in (result.permissions ?? {})).toBe(false);
    expect(result.permissions?.geolocation).toBe(true);
    expect(result.gpu).toBeUndefined();
    const primitive = { gpu: { requestAdapter: async () => ({ info: 5 as never }) } };
    expect(
      (await collectAsyncEnvironment(primitive, undefined, { gpu: true })).gpu,
    ).toBeUndefined();
  });

  it('trims trailing .0 segments in linear time, even for a hostile value', () => {
    const hostile = `${'.0'.repeat(200_000)}x`;
    const started = cpuNowMs();
    expect(preciseOsVersion('macos', hostile, '1')).toBe(hostile);
    expect(cpuNowMs() - started).toBeLessThan(500);
    expect(preciseOsVersion('macos', '1.0.0.0.0', '1')).toBe('1');
    expect(preciseOsVersion('macos', '.0', '1')).toBe('');
    expect(preciseOsVersion('macos', '10.0.5.0', '1')).toBe('10.0.5');
  });

  it('keeps only well-typed UA-CH values, so a polyfill or extension cannot break report assembly later', async () => {
    const bad = {
      userAgentData: {
        getHighEntropyValues: async () => ({
          platformVersion: 15,
          architecture: null,
          model: ['x'],
          formFactors: null,
          fullVersionList: [null, { brand: 'Chromium' }, { brand: 'Chromium', version: '9.9' }],
        }),
      },
    };
    const result = await collectAsyncEnvironment(bad);
    expect(result.uaData).toEqual({ fullVersionList: [{ brand: 'Chromium', version: '9.9' }] });
    const empty = { userAgentData: { getHighEntropyValues: async () => 'nope' } };
    expect((await collectAsyncEnvironment(empty)).uaData).toBeUndefined();
    const notAList = {
      userAgentData: {
        getHighEntropyValues: async () => ({ fullVersionList: 'x', formFactors: ['A', 3] }),
      },
    };
    expect((await collectAsyncEnvironment(notAList)).uaData).toEqual({ formFactors: ['A'] });
  });

  it('can skip UA-CH, which the launch uses for the deferred opt-in read', async () => {
    const getHighEntropyValues = vi.fn(async () => ({ platformVersion: '1' }));
    const result = await collectAsyncEnvironment({ userAgentData: { getHighEntropyValues } }, 100, {
      uaData: false,
    });
    expect(getHighEntropyValues).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });

  it('reads only the sources it is asked for', async () => {
    const nav = {
      userAgentData: { getHighEntropyValues: async () => ({ platformVersion: '1.2.3' }) },
      permissions: { query: async () => ({ state: 'granted' }) },
      gpu: { requestAdapter: async () => ({ info: { vendor: 'apple' } }) },
    };
    const off = await collectAsyncEnvironment(nav, 100, { permissions: false, gpu: false });
    expect(off).toEqual({ uaData: { platformVersion: '1.2.3' } });
    const gpuOnly = await collectAsyncEnvironment(nav, 100, { permissions: false, gpu: true });
    expect(gpuOnly.permissions).toBeUndefined();
    expect(gpuOnly.gpu).toEqual({ vendor: 'apple' });
    const permsOnly = await collectAsyncEnvironment(nav, 100, { permissions: true, gpu: false });
    expect(permsOnly.gpu).toBeUndefined();
    expect(permsOnly.permissions?.camera).toBe(true);
  });

  it('uses the real navigator by default and never throws', async () => {
    await expect(collectAsyncEnvironment()).resolves.toBeTypeOf('object');
  });

  it('never reads device labels, ids or positions: only the listed permission names are queried', () => {
    expect([...WEB_PERMISSIONS]).toEqual([
      'geolocation',
      'notifications',
      'camera',
      'microphone',
      'clipboard-read',
      'clipboard-write',
      'persistent-storage',
      'midi',
      'push',
      'screen-wake-lock',
    ]);
  });
});

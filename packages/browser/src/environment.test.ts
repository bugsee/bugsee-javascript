import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BrowserProbe,
  buildBrowserEnvironment,
  realBrowserProbe,
  withoutPageState,
} from './environment';
import type { AsyncEnvironment } from './environment-extras';

// A probe with every reader populated (the Chromium-rich case).
const CHROME_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36';

const fullProbe: BrowserProbe = {
  userAgent: () => CHROME_MAC_UA,
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-GB',
  utcOffsetMinutes: () => -480,
  screenWidth: () => 1920,
  screenHeight: () => 1080,
  pixelRatio: () => 2,
  deviceMemoryBytes: () => 8 * 1024 ** 3,
  cpuCount: () => 16,
};

// The non-Chromium case: deviceMemory + hardwareConcurrency unsupported.
const minimalProbe: BrowserProbe = {
  ...fullProbe,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

// A defined-but-zero case: the omit guards are `!== undefined`, NOT truthiness, so a real 0 is kept.
const zeroProbe: BrowserProbe = {
  ...fullProbe,
  deviceMemoryBytes: () => 0,
  cpuCount: () => 0,
};

describe('buildBrowserEnvironment — platform is the OS, not the runtime', () => {
  it('reports NO memory_total, because no browser API returns the real figure', () => {
    // navigator.deviceMemory is the only memory reading a page gets, and it is deliberately coarse: a
    // 64 GB machine reports 32 (measured, Chrome 151). `memory_total` means ACTUAL physical RAM on
    // every other Bugsee SDK — node reads os.totalmem, Android reads MemoryInfo — and the viewer
    // synthesizes a "System memory (RAM) / Total" trace straight from it
    // (recording-helper.service.ts:186). Filling it with a rounded bucket puts a confidently wrong
    // number under an exact label. The reading is not discarded: it goes out as the
    // `ram_system_advertised` trace instead, which is exactly what Android means by "advertised".
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect('memory_total' in env.platform).toBe(false);
    expect('memory_total' in (env.hardware as object)).toBe(false);
  });

  it('reports the host OS and its version, not the sandbox tag and the user agent', () => {
    // The defect this replaced: the web tier sent `type: 'web'` and the
    // WHOLE user-agent string as `version` — the field the backend indexes as `os_version` — so a
    // browser session was the only kind of Bugsee session that named no operating system at all.
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(env.platform).toEqual({
      type: 'macos',
      version: '10.15.7',
      utc_offset: -480,
      locale: 'en-GB',
    });
    expect(env.platform.version).not.toContain('Mozilla'); // never the UA string again
  });

  it('omits memory_total when deviceMemory is unsupported', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, minimalProbe);
    expect(env.platform).toEqual({
      type: 'macos',
      version: '10.15.7',
      utc_offset: -480,
      locale: 'en-GB',
    });
    expect('memory_total' in env.platform).toBe(false);
  });

  it('falls back to the parsed user agent when UA-CH is unavailable (Firefox/Safari)', () => {
    const firefoxProbe: BrowserProbe = {
      ...fullProbe,
      userAgent: () =>
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
      uaDataPlatform: () => undefined,
    };
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, firefoxProbe);
    expect(env.platform.type).toBe('windows');
    expect(env.platform.version).toBe('10');
  });

  it('survives a probe with NO uaDataPlatform at all, falling back to the user agent', () => {
    // `systemProbe` is a PUBLIC launch option (packages/browser/src/launch.ts:212), so a caller can
    // hand us a probe built against an older shape of this interface. Calling a method it does not
    // have threw a TypeError inside the environment build — which happens during report ASSEMBLY, so
    // the symptom was every report silently vanishing, not a visible crash. Found by the replay e2e,
    // whose fixture was cast `as never` and so escaped the compiler entirely.
    const { uaDataPlatform: _omitted, ...withoutUaData } = fullProbe;
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, withoutUaData as BrowserProbe);
    expect(env.platform.type).toBe('macos'); // parsed from the UA instead
    expect(env.platform.version).toBe('10.15.7');
  });

  it('prefers the browser’s DECLARED platform over a disagreeing user agent', () => {
    const spoofed: BrowserProbe = { ...fullProbe, uaDataPlatform: () => 'Windows' };
    expect(buildBrowserEnvironment({ sdkVersion: '1.0.0' }, spoofed).platform.type).toBe('windows');
  });
});

describe('buildBrowserEnvironment — browser identity', () => {
  it('fills the browser block the backend has always declared', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(env.browser).toEqual({
      type: 'Chrome',
      version: '119.0.0.0',
      user_agent: CHROME_MAC_UA,
    });
  });

  it('puts the BROWSER version in runtime.version, which used to be empty', () => {
    // `runtime.type` stays 'web' (it is a closed enum the schema pins); its version had nowhere to
    // come from while the browser identity was unparsed, so every web session shipped ''.
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(env.runtime).toEqual({ type: 'web', version: '119.0.0.0' });
  });

  it('reports an OS it cannot place as "unknown", never as an empty string', () => {
    // `platform.type: ''` is "missing" to the session endpoint, which rejects it PERMANENTLY — so a
    // visitor on an unrecognised agent (a console browser, a bot, a stripped-down embedded view) lost
    // every report they would ever have sent. The OS field is mandatory; "unknown" is a valid answer.
    const unknown: BrowserProbe = {
      ...fullProbe,
      userAgent: () => 'SomeRobot/1.0',
      uaDataPlatform: () => undefined,
    };
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, unknown);

    expect(env.platform.type).toBe('unknown');
    expect(env.platform.version).toBe('');
  });

  it('names an unidentifiable agent "unknown" and ships its raw user agent, the one case that needs it', () => {
    // A bare `{type: '', version: ''}` would render as an empty, icon-less Browser section, so the block
    // says "unknown" — and carries the raw string, which is what lets someone work out what it was.
    const unknown: BrowserProbe = { ...fullProbe, userAgent: () => 'SomeRobot/1.0' };
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, unknown);
    expect(env.browser).toEqual({ type: 'unknown', version: '', user_agent: 'SomeRobot/1.0' });
    expect(env.runtime).toEqual({ type: 'web', version: '' });
  });
});

describe('buildBrowserEnvironment — what the browser itself can add', () => {
  const rich: AsyncEnvironment = {
    uaData: {
      platformVersion: '26.6.2',
      architecture: 'arm',
      bitness: '64',
      model: 'Pixel 9',
      formFactors: ['Mobile'],
      fullVersionList: [{ brand: 'Google Chrome', version: '156.0.8078.4' }],
    },
    permissions: { geolocation: true, notifications: false },
    gpu: { vendor: 'apple', renderer: 'Apple M3', architecture: 'metal-3' },
  };
  const hintsProbe: BrowserProbe = {
    ...fullProbe,
    hints: () => ({
      languages: ['en-US', 'de'],
      webdriver: true,
      cookiesEnabled: true,
      secureContext: true,
      standalone: false,
      maxTouchPoints: 5,
    }),
  };

  it('replaces the frozen OS and browser versions with the real ones', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', asyncEnv: rich }, fullProbe);
    expect(env.platform.version).toBe('26.6.2');
    expect(env.browser?.version).toBe('156.0.8078.4');
    expect(env.runtime.version).toBe('156.0.8078.4');
  });

  it('fills architecture, model, form factors and the GPU from UA-CH and WebGPU', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', asyncEnv: rich }, fullProbe);
    expect(env.hardware).toMatchObject({
      arch: 'arm64',
      model: 'Pixel 9',
      form_factors: ['Mobile'],
      gpu: { vendor: 'apple', renderer: 'Apple M3', architecture: 'metal-3' },
    });
  });

  it('leaves out an empty model and an unrecognised architecture rather than writing blanks', () => {
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.0.0',
        asyncEnv: { uaData: { model: '', architecture: 'riscv', formFactors: [] } },
      },
      fullProbe,
    );
    expect('model' in (env.hardware as object)).toBe(false);
    expect('arch' in (env.hardware as object)).toBe(false);
    expect('form_factors' in (env.hardware as object)).toBe(false);
  });

  it('reports permissions under app.permissions', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', asyncEnv: rich }, fullProbe);
    expect(env.app?.permissions).toEqual({ geolocation: true, notifications: false });
  });

  it('turns navigator.languages into the structured locale the viewer already renders', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, hintsProbe);
    expect(env.platform.locale_extended_info).toEqual({
      chosen_locales: ['en-US', 'de'],
      format_locale: 'en-GB',
      display_locale: 'en-US',
    });
  });

  it('carries the navigator hints into the browser and hardware blocks', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, hintsProbe);
    expect(env.browser).toEqual({
      type: 'Chrome',
      version: '119.0.0.0',
      user_agent: CHROME_MAC_UA,
      automated: true,
      cookies_enabled: true,
      secure_context: true,
      standalone: false,
    });
    expect((env.hardware as { max_touch_points?: number }).max_touch_points).toBe(5);
  });

  it('changes nothing when there is no async data and no hints (an older probe or browser)', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(env.platform).toEqual({
      type: 'macos',
      version: '10.15.7',
      utc_offset: -480,
      locale: 'en-GB',
    });
    expect(env.browser).toEqual({
      type: 'Chrome',
      version: '119.0.0.0',
      user_agent: CHROME_MAC_UA,
    });
    expect(env.app?.permissions).toBeUndefined();
    expect('locale_extended_info' in env.platform).toBe(false);
  });

  it('survives a probe whose hints throw', () => {
    const throwing: BrowserProbe = {
      ...fullProbe,
      hints: () => {
        throw new Error('custom probe broke');
      },
    };
    expect(buildBrowserEnvironment({ sdkVersion: '1.0.0' }, throwing).browser?.type).toBe('Chrome');
  });

  it('keeps a real false and 0: the diagnostic values are exactly those', () => {
    const falsy: BrowserProbe = {
      ...fullProbe,
      hints: () => ({
        webdriver: false,
        cookiesEnabled: false,
        secureContext: false,
        standalone: false,
        maxTouchPoints: 0,
      }),
    };
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, falsy);
    expect(env.browser).toMatchObject({
      automated: false,
      cookies_enabled: false,
      secure_context: false,
      standalone: false,
    });
    expect((env.hardware as { max_touch_points?: number }).max_touch_points).toBe(0);
  });

  it('never takes the GREASE brand as the version of an agent it could not identify', () => {
    const unknown: BrowserProbe = { ...fullProbe, userAgent: () => 'SomeRobot/1.0' };
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.0.0',
        asyncEnv: { uaData: { fullVersionList: [{ brand: 'Not A;Brand', version: '99.0.0.0' }] } },
      },
      unknown,
    );
    expect(env.browser?.version).toBe('');
    expect(env.runtime.version).toBe('');
  });

  it('the real probe reads the hints from the live navigator and window', () => {
    vi.stubGlobal('navigator', {
      userAgent: 'UA/9',
      languages: ['fr-FR', 'en'],
      webdriver: false,
      cookieEnabled: true,
      maxTouchPoints: 3,
    });
    vi.stubGlobal('isSecureContext', true);
    expect(realBrowserProbe.hints?.()).toMatchObject({
      languages: ['fr-FR', 'en'],
      webdriver: false,
      cookiesEnabled: true,
      secureContext: true,
      maxTouchPoints: 3,
    });
  });
});

describe('buildBrowserEnvironment — hardware', () => {
  it('maps screen/pixel/cpu/memory, with device_id from input', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', deviceId: 'dev-1' }, fullProbe);
    expect(env.hardware).toEqual({
      screen: { width: 1920, height: 1080, scale: 2 },
      device_id: 'dev-1',
      cpu_count: 16,
    });
  });

  it('omits cpu_count and memory_total when unsupported, defaults device_id to null', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, minimalProbe);
    expect(env.hardware).toEqual({
      screen: { width: 1920, height: 1080, scale: 2 },
      device_id: null,
    });
    // The keys must be truly ABSENT, not present-with-undefined (which toEqual silently ignores).
    expect('cpu_count' in (env.hardware as object)).toBe(false);
    expect('memory_total' in (env.hardware as object)).toBe(false);
  });

  it('keeps a defined-but-zero cpu_count (omit guard is !== undefined, not falsy)', () => {
    // memory_total is gone from both blocks (see the OS section above), so only cpu_count is left to
    // guard here — and the falsy-vs-undefined distinction still matters for it.
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, zeroProbe);
    expect((env.hardware as { cpu_count: unknown }).cpu_count).toBe(0);
    expect('memory_total' in env.platform).toBe(false);
    expect('memory_total' in (env.hardware as object)).toBe(false);
  });
});

describe('buildBrowserEnvironment — app', () => {
  it('defaults app fields when no app metadata is supplied', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(env.app).toEqual({
      package_id: 'unknown',
      version: '0.0.0',
      build: '0',
      debuggable: false,
    });
  });

  it('preserves explicit empty-string identity fields (?? keeps "", does not substitute defaults)', () => {
    const env = buildBrowserEnvironment(
      { sdkVersion: '1.0.0', deviceId: '', appId: '', appVersion: '', appBuild: '' },
      fullProbe,
    );
    expect((env.hardware as { device_id: unknown }).device_id).toBe('');
    expect(env.app).toEqual({ package_id: '', version: '', build: '', debuggable: false });
  });

  it('uses supplied app metadata', () => {
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.0.0',
        appId: 'com.acme.web',
        appVersion: '2.3.4',
        appBuild: '42',
        debuggable: true,
      },
      fullProbe,
    );
    expect(env.app).toEqual({
      package_id: 'com.acme.web',
      version: '2.3.4',
      build: '42',
      debuggable: true,
    });
  });
});

describe('buildBrowserEnvironment — sdk', () => {
  it('sets sdk version and type, omitting build/options when absent', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.2.3' }, fullProbe);
    expect(env.sdk).toEqual({ version: '1.2.3', type: 'javascript' });
    // Truly ABSENT, not present-with-undefined (which toEqual silently ignores).
    expect('build' in env.sdk).toBe(false);
    expect('options' in env.sdk).toBe(false);
  });

  it('keeps a defined-but-empty sdk build (omit guard is !== undefined, not falsy)', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.2.3', sdkBuild: '' }, fullProbe);
    expect('build' in env.sdk).toBe(true);
    expect(env.sdk.build).toBe('');
  });

  it('includes sdk build and wire-translates canonical option keys (dots → colons)', () => {
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.2.3',
        sdkBuild: 'abc1234',
        options: { 'com.bugsee.option.capture.network': true },
      },
      fullProbe,
    );
    expect(env.sdk).toEqual({
      version: '1.2.3',
      type: 'javascript',
      build: 'abc1234',
      options: { 'com:bugsee:option:capture:network': true },
    });
  });
});

describe('realBrowserProbe', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads navigator.userAgentData.platform where the browser exposes it', () => {
    // The reader is OPTIONAL on the interface (a caller's own probe may predate it), but the REAL
    // probe must implement it — asserted explicitly, so `?.()` below cannot pass by short-circuiting
    // if the method were ever dropped.
    expect(typeof realBrowserProbe.uaDataPlatform).toBe('function');
    vi.stubGlobal('navigator', { userAgent: 'UA/9', userAgentData: { platform: 'macOS' } });
    expect(realBrowserProbe.uaDataPlatform?.()).toBe('macOS');
  });

  it('returns undefined for uaDataPlatform on a browser without UA-CH', () => {
    expect(typeof realBrowserProbe.uaDataPlatform).toBe('function');
    vi.stubGlobal('navigator', { userAgent: 'UA/9' });
    expect(realBrowserProbe.uaDataPlatform?.()).toBeUndefined();
    // ...and when userAgentData exists but carries no platform (a partial/polyfilled shim).
    vi.stubGlobal('navigator', { userAgent: 'UA/9', userAgentData: {} });
    expect(realBrowserProbe.uaDataPlatform?.()).toBeUndefined();
  });

  it('reads navigator / screen / window values (used by default)', () => {
    vi.stubGlobal('navigator', { userAgent: 'UA/9', hardwareConcurrency: 12, deviceMemory: 4 });
    vi.stubGlobal('screen', { width: 800, height: 600 });
    vi.stubGlobal('window', { devicePixelRatio: 3 });
    expect(realBrowserProbe.userAgent()).toBe('UA/9');
    expect(realBrowserProbe.screenWidth()).toBe(800);
    expect(realBrowserProbe.screenHeight()).toBe(600);
    expect(realBrowserProbe.pixelRatio()).toBe(3);
    expect(realBrowserProbe.cpuCount()).toBe(12);
    expect(realBrowserProbe.deviceMemoryBytes()).toBe(4 * 1024 ** 3);
  });

  it('locale comes from Intl resolvedOptions (host-independent)', () => {
    // Control the Intl source so a constant-string mutant is caught regardless of the host locale.
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ locale: 'zz-ZZ' } as Intl.ResolvedDateTimeFormatOptions);
    expect(realBrowserProbe.locale()).toBe('zz-ZZ');
    spy.mockRestore();
  });

  it('utcOffsetMinutes negates getTimezoneOffset (positive east), robust to the host TZ', () => {
    const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(300); // UTC-5
    expect(realBrowserProbe.utcOffsetMinutes()).toBe(-300); // a dropped `-` would yield 300
    spy.mockRestore();
  });

  it('returns undefined for deviceMemory/cpuCount when the navigator lacks them', () => {
    vi.stubGlobal('navigator', { userAgent: 'UA' });
    expect(realBrowserProbe.deviceMemoryBytes()).toBeUndefined();
    expect(realBrowserProbe.cpuCount()).toBeUndefined();
  });

  it('is the default probe used by buildBrowserEnvironment', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
    });
    vi.stubGlobal('screen', { width: 1024, height: 768 });
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' });
    expect(env.platform.type).toBe('linux');
    expect(env.browser).toMatchObject({ type: 'Chrome', version: '119.0.0.0' });
    expect((env.hardware as { screen: { width: number } }).screen.width).toBe(1024);
  });
});

describe('buildBrowserEnvironment — app.uptime_s (document lifetime at session start)', () => {
  it('writes the floored whole-second snapshot it is given', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', uptimeSeconds: 3.99 }, fullProbe);
    expect(env.app?.uptime_s).toBe(3);
  });

  it('keeps a real 0 (launch at page load) and omits an absent or unusable value', () => {
    expect(
      buildBrowserEnvironment({ sdkVersion: '1.0.0', uptimeSeconds: 0.2 }, fullProbe).app?.uptime_s,
    ).toBe(0);
    expect(
      buildBrowserEnvironment({ sdkVersion: '1.0.0', uptimeSeconds: 0 }, fullProbe).app?.uptime_s,
    ).toBe(0);
    for (const uptimeSeconds of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      const env = buildBrowserEnvironment({ sdkVersion: '1.0.0', uptimeSeconds }, fullProbe);
      expect('uptime_s' in (env.app ?? {})).toBe(false);
    }
  });

  it('the real probe reports performance.now() / 1000 (seconds since timeOrigin)', () => {
    vi.stubGlobal('performance', { now: () => 12_500 });
    try {
      expect(realBrowserProbe.uptimeSeconds?.()).toBe(12.5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('withoutPageState', () => {
  it('drops app.uptime_s and keeps every other field, without mutating the input', () => {
    const env = buildBrowserEnvironment(
      { sdkVersion: '1.0.0', appVersion: '2.0.0', uptimeSeconds: 5 },
      fullProbe,
    );
    expect(env.app?.uptime_s).toBe(5);
    const stripped = withoutPageState(env);
    expect('uptime_s' in (stripped.app ?? {})).toBe(false);
    expect(stripped.app?.version).toBe('2.0.0');
    expect(stripped.sdk).toEqual(env.sdk);
    expect(env.app?.uptime_s).toBe(5);
  });

  it('also drops the permission snapshot, which belongs to the page that crashed, not this one', () => {
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.0.0',
        uptimeSeconds: 5,
        asyncEnv: { permissions: { camera: true } },
      },
      fullProbe,
    );
    const stripped = withoutPageState(env);
    expect(stripped.app).not.toHaveProperty('permissions');
    expect(stripped.app).not.toHaveProperty('uptime_s');
    expect(stripped.app?.package_id).toBe('unknown');
    expect(env.app?.permissions).toEqual({ camera: true }); // input untouched
  });

  it('drops a permission snapshot even when there is no uptime to drop', () => {
    const env = buildBrowserEnvironment(
      { sdkVersion: '1.0.0', asyncEnv: { permissions: { camera: false } } },
      fullProbe,
    );
    expect(withoutPageState(env).app).not.toHaveProperty('permissions');
  });

  it('drops the live page’s display mode and secure-context flags, keeping the rest of the browser block', () => {
    const env = buildBrowserEnvironment(
      { sdkVersion: '1.0.0' },
      {
        ...fullProbe,
        hints: () => ({ standalone: true, secureContext: true, webdriver: true }),
      },
    );
    const stripped = withoutPageState(env);
    expect(stripped.browser).not.toHaveProperty('standalone');
    expect(stripped.browser).not.toHaveProperty('secure_context');
    expect(stripped.browser).toMatchObject({ type: 'Chrome', automated: true });
    expect(env.browser).toMatchObject({ standalone: true }); // input untouched
  });

  it('drops standalone alone, and secure_context alone', () => {
    const only = (hints: Record<string, boolean>) =>
      withoutPageState(
        buildBrowserEnvironment({ sdkVersion: '1.0.0' }, { ...fullProbe, hints: () => hints }),
      );
    expect(only({ standalone: true }).browser).not.toHaveProperty('standalone');
    expect(only({ secureContext: true }).browser).not.toHaveProperty('secure_context');
  });

  it('returns an envelope that has no uptime (or no app) unchanged', () => {
    const noUptime = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, fullProbe);
    expect(withoutPageState(noUptime)).toBe(noUptime);
    const noApp = { ...noUptime, app: undefined };
    expect(withoutPageState(noApp)).toBe(noApp);
  });
});

describe('buildBrowserEnvironment - iPadOS / iPhone desktop mode (#627)', () => {
  const macUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  const probeWith = (maxTouchPoints: number): BrowserProbe => ({
    userAgent: () => macUa,
    locale: () => 'en-US',
    utcOffsetMinutes: () => 0,
    deviceMemoryBytes: () => undefined,
    cpuCount: () => 4,
    screenWidth: () => 820,
    screenHeight: () => 1180,
    pixelRatio: () => 2,
    hints: () => ({ maxTouchPoints }),
  });

  it('reports a touch device with a Macintosh UA as ios, with an empty version', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, probeWith(5));
    expect(env.platform.type).toBe('ios');
    expect(env.platform.version).toBe('');
    expect(env.hardware?.max_touch_points).toBe(5);
  });

  it('reports a real Mac (0 touch points) as macos 10.15.7', () => {
    const env = buildBrowserEnvironment({ sdkVersion: '1.0.0' }, probeWith(0));
    expect(env.platform.type).toBe('macos');
    expect(env.platform.version).toBe('10.15.7');
  });

  it('a UA-CH macOS declaration with touch and a platformVersion stays macos (never an ios label on a macOS version)', () => {
    const env = buildBrowserEnvironment(
      {
        sdkVersion: '1.0.0',
        asyncEnv: { uaData: { platformVersion: '15.1.0' } } as AsyncEnvironment,
      },
      { ...probeWith(5), uaDataPlatform: () => 'macOS' },
    );
    expect(env.platform).toMatchObject({ type: 'macos', version: '15.1' });
  });
});

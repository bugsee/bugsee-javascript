import { serviceToken } from '@bugsee/core';
import { type EnvironmentEnvelope, optionsToWire } from '@bugsee/protocol';
import { MathFloor, NumberIsFinite } from '@bugsee/util';
import {
  type AsyncEnvironment,
  architectureOf,
  type NavigatorHints,
  preciseBrowserVersion,
  preciseOsVersion,
  readNavigatorHints,
} from './environment-extras';
import { detectBrowser, detectOs, UNKNOWN_OS } from './user-agent';

// Builds the environment envelope for the browser from navigator/screen/window/Intl. System reads
// go through an injectable BrowserProbe so the mapping is testable deterministically (the DOM globals
// are stubbed in tests); realBrowserProbe is the default. Pure given (input, probe) — persistence
// (device_id) is the caller's concern. Canonical (dotted) option keys are translated to colon wire form
// for sdk.options here, because the server treats dots as nested-document paths.
//
// The OS and the browser are identified IN THE BROWSER (see ./user-agent.ts), from
// `navigator.userAgentData.platform` where the browser declares it and a user-agent parse otherwise.
// This used to be deferred to the backend — `platform.type: 'web'` with the raw UA string as
// `platform.version` — which left a browser session as the only kind naming no OS at all, in the very
// field the backend indexes as `os_version`. Doing it here also costs the
// server nothing per report. hardware.manufacturer stays omitted: no browser exposes it (hardware.model comes from UA-CH, Android only).
// deviceMemory + hardwareConcurrency are non-standard / not-everywhere, so their readers are optional
// and the builder omits absent fields.

export interface BrowserProbe {
  userAgent(): string;
  /**
   * `navigator.userAgentData.platform` — the browser's own declaration of its OS ('macOS', 'Windows',
   * 'Android', …). Chromium-only; undefined on Firefox/Safari, where the UA parse is the only source.
   *
   * OPTIONAL, and called optionally, because `systemProbe` is a public launch option: a caller may hand
   * us a probe written against an older shape of this interface, and a missing method must degrade to
   * the user-agent parse rather than throw. It threw once — inside report ASSEMBLY, so every report
   * silently disappeared instead of failing visibly.
   */
  uaDataPlatform?(): string | undefined;
  locale(): string;
  /** Offset from UTC in minutes, positive east (e.g. UTC+2 → 120). */
  utcOffsetMinutes(): number;
  screenWidth(): number;
  screenHeight(): number;
  pixelRatio(): number;
  /** navigator.deviceMemory as bytes (GB × 1024³); undefined where unsupported (non-Chromium). */
  deviceMemoryBytes(): number | undefined;
  /** navigator.hardwareConcurrency; undefined on browsers that don't expose it. */
  cpuCount(): number | undefined;
  /**
   * Synchronous navigator hints (languages, webdriver, cookies, secure context, standalone, touch points). OPTIONAL and
   * called optionally, for the same reason as `uaDataPlatform`.
   */
  hints?(): NavigatorHints;
  /**
   * Seconds since the document's time origin (`performance.now() / 1000`, fractional). OPTIONAL and called
   * optionally: a probe without a clock leaves `app.uptime_s` out.
   */
  uptimeSeconds?(): number | undefined;
}

// Service token for the browser probe — registered by `launch` so the resolved probe is resolvable.
// Reuses the 'systemProbe' identifier (the cross-platform "the platform probe" slot; node uses it too).
export const BrowserProbeToken = serviceToken<BrowserProbe>('systemProbe');

export const realBrowserProbe: BrowserProbe = {
  userAgent: () => navigator.userAgent,
  uaDataPlatform: () =>
    (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform,
  locale: () => new Intl.DateTimeFormat().resolvedOptions().locale,
  utcOffsetMinutes: () => -new Date().getTimezoneOffset(),
  screenWidth: () => screen.width,
  screenHeight: () => screen.height,
  pixelRatio: () => window.devicePixelRatio,
  deviceMemoryBytes: () => {
    const gb = (navigator as { deviceMemory?: number }).deviceMemory;
    return gb === undefined ? undefined : gb * 1024 ** 3;
  },
  cpuCount: () => (navigator as { hardwareConcurrency?: number }).hardwareConcurrency,
  uptimeSeconds: () => performance.now() / 1000,
  hints: () => readNavigatorHints(),
};

export interface BrowserEnvironmentInput {
  /** SDK package version (sdk.version). */
  sdkVersion: string;
  /** app.package_id (default 'unknown'). */
  appId?: string;
  /** app.version (default '0.0.0'). */
  appVersion?: string;
  /** app.build (default '0'). */
  appBuild?: string;
  /** sdk.build — git SHA; omitted when absent. */
  sdkBuild?: string;
  /** sdk.options — canonical dotted option keys; wire-translated to colon form here. Omitted when absent. */
  options?: Record<string, unknown>;
  /** app.debuggable (default false). */
  debuggable?: boolean;
  /** hardware.device_id — persisted UUID supplied by the caller (null when none). */
  deviceId?: string;
  /**
   * Seconds since the document's time origin at the moment the capture session STARTED (a snapshot taken
   * once by the caller). Written as `app.uptime_s`, floored; omitted when absent or not a finite number >= 0.
   */
  uptimeSeconds?: number;
  /** UA-CH, permission and GPU values resolved after launch (see environment-extras.ts); absent until they arrive. */
  asyncEnv?: AsyncEnvironment;
}

/**
 * The environment WITHOUT the state of THIS page, for rebuilding a PRIOR page's incident at recovery: `app.uptime_s`, the
 * permission snapshot and the display mode / secure-context flags are the live page's, so they would be wrong for the old incident. Omitted rather than wrong.
 */
export function withoutPageState(env: EnvironmentEnvelope): EnvironmentEnvelope {
  const { uptime_s: _uptime, permissions: _permissions, ...app } = env.app ?? {};
  const {
    standalone: _standalone,
    secure_context: _secure,
    ...browser
  } = (env.browser ?? {}) as Record<string, unknown>;
  const touchesApp = env.app !== undefined && ('uptime_s' in env.app || 'permissions' in env.app);
  const touchesBrowser =
    env.browser !== undefined && ('standalone' in env.browser || 'secure_context' in env.browser);
  if (!touchesApp && !touchesBrowser) return env;
  return {
    ...env,
    ...(touchesApp ? { app } : {}),
    ...(touchesBrowser ? { browser: browser as typeof env.browser } : {}),
  };
}

/** A custom probe's hints must never break report assembly. */
function readHints(probe: BrowserProbe): NavigatorHints {
  try {
    return probe.hints?.() ?? {};
  } catch {
    return {};
  }
}

export function buildBrowserEnvironment(
  input: BrowserEnvironmentInput,
  probe: BrowserProbe = realBrowserProbe,
): EnvironmentEnvelope {
  // NO memory_total, on either block. `navigator.deviceMemory` is the only memory reading a page gets
  // and it is a deliberately coarse bucket — a 64 GB machine reports 32 (measured, Chrome 151) —
  // while `memory_total` means ACTUAL physical RAM on every other Bugsee SDK (node reads os.totalmem,
  // Android reads MemoryInfo). The viewer synthesizes its "System memory (RAM) / Total" trace directly
  // from this field (recording-helper.service.ts:186), so filling it with a bucket put a confidently
  // wrong number under an exact label. The reading still ships, as the `ram_system_advertised` TRACE —
  // Android's own name for "advertised memory ... might be different from getSystemTotalMemory()".
  const cpuCount = probe.cpuCount();
  const userAgent = probe.userAgent();
  const hints = readHints(probe);
  const os = detectOs(userAgent, probe.uaDataPlatform?.(), hints.maxTouchPoints);
  const browser = detectBrowser(userAgent);
  const uaData = input.asyncEnv?.uaData;
  const gpu = input.asyncEnv?.gpu;
  // The UA-CH values are the real ones; the user agent is frozen (macOS stays 10.15.7, Chrome ends in .0.0.0).
  const osVersion = preciseOsVersion(os.type, uaData?.platformVersion, os.version);
  const browserVersion =
    preciseBrowserVersion(browser.type, uaData?.fullVersionList) ?? browser.version;
  const arch = architectureOf(uaData?.architecture, uaData?.bitness);
  return {
    // The OS, matching what every other Bugsee SDK puts here.
    platform: {
      type: os.type || UNKNOWN_OS,
      version: osVersion,
      utc_offset: probe.utcOffsetMinutes(),
      locale: probe.locale(),
      ...(hints.languages !== undefined
        ? {
            locale_extended_info: {
              chosen_locales: hints.languages,
              format_locale: probe.locale(),
              display_locale: hints.languages[0],
            },
          }
        : {}),
    },
    // Always present: an agent the parser cannot place is "unknown", and the raw string is what lets someone work out
    // what it was. (A bare `{type: '', version: ''}` would render as an empty, icon-less section.)
    browser: {
      type: browser.type !== '' ? browser.type : 'unknown',
      version: browserVersion,
      user_agent: userAgent,
      ...(hints.webdriver !== undefined ? { automated: hints.webdriver } : {}),
      ...(hints.cookiesEnabled !== undefined ? { cookies_enabled: hints.cookiesEnabled } : {}),
      ...(hints.secureContext !== undefined ? { secure_context: hints.secureContext } : {}),
      ...(hints.standalone !== undefined ? { standalone: hints.standalone } : {}),
    },
    // `type` stays the closed RuntimeType enum ('web'); the browser's own version is the nearest
    // thing a page has to a runtime version, and this field shipped empty until it had a parser.
    runtime: {
      type: 'web',
      version: browserVersion,
    },
    hardware: {
      // The screen in CSS pixels, and the raw `devicePixelRatio` as `scale`: the shape the appserver declares and the viewer
      // reads (this used to be `screen_width`/`screen_height`/`pixel_ratio`, which no schema declares, so all three were
      // dropped on ingest). No `width_px`/`height_px`: on Chromium `screen.width` ignores page zoom while `devicePixelRatio`
      // includes it, so their product is inflated by the zoom factor. The `displays` trace carries the device pixels, with
      // the zoom correction and the rules for when it can be trusted.
      screen: {
        width: probe.screenWidth(),
        height: probe.screenHeight(),
        scale: probe.pixelRatio(),
      },
      device_id: input.deviceId ?? null,
      ...(cpuCount !== undefined ? { cpu_count: cpuCount } : {}),
      ...(arch !== undefined ? { arch } : {}),
      ...(uaData?.model ? { model: uaData.model } : {}),
      ...(uaData?.formFactors !== undefined && uaData.formFactors.length > 0
        ? { form_factors: uaData.formFactors }
        : {}),
      ...(hints.maxTouchPoints !== undefined ? { max_touch_points: hints.maxTouchPoints } : {}),
      ...(gpu !== undefined ? { gpu } : {}),
    },
    app: {
      package_id: input.appId ?? 'unknown',
      version: input.appVersion ?? '0.0.0',
      build: input.appBuild ?? '0',
      debuggable: input.debuggable ?? false,
      ...(input.asyncEnv?.permissions !== undefined
        ? { permissions: input.asyncEnv.permissions }
        : {}),
      ...(input.uptimeSeconds !== undefined &&
      NumberIsFinite(input.uptimeSeconds) &&
      input.uptimeSeconds >= 0
        ? { uptime_s: MathFloor(input.uptimeSeconds) }
        : {}),
    },
    sdk: {
      version: input.sdkVersion,
      type: 'javascript',
      ...(input.sdkBuild !== undefined ? { build: input.sdkBuild } : {}),
      ...(input.options !== undefined ? { options: optionsToWire(input.options) } : {}),
    },
  };
}

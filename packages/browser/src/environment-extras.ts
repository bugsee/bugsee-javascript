import {
  ArrayIsArray,
  NumberIsNaN,
  NumberParseInt,
  ObjectFromEntries,
  ObjectKeys,
} from '@bugsee/util';
// What a browser can tell us about itself beyond the frozen user-agent string, for the environment envelope.
//
// Two kinds of source, because that is how the platform splits them:
//  - SYNCHRONOUS hints (`readNavigatorHints`): plain navigator/window properties, read per report.
//  - ASYNCHRONOUS values (`collectAsyncEnvironment`): UA-CH high-entropy values, the Permissions API and the WebGPU
//    adapter. Collected ONCE at launch and merged into every later report, so a report built before they resolve is
//    simply without them rather than late.
//
// Everything here is best-effort, read-only and never throws. Nothing prompts the user: `permissions.query` reports a
// state and never asks, and the WebGPU adapter is only asked for its INFO (vendor/architecture/description), never a
// device. Deliberately NOT read: geolocation, device labels/ids, plugins/mimeTypes, ad-tech APIs, DNT/GPC.

/** The union of what the readers below use; every member optional so a fake or an old browser need not provide it. */
export interface NavigatorLike {
  languages?: readonly string[];
  webdriver?: boolean;
  cookieEnabled?: boolean;
  maxTouchPoints?: number;
  /** Safari's installed-web-app flag. */
  standalone?: boolean;
  userAgentData?: { getHighEntropyValues?(hints: string[]): Promise<unknown> };
  permissions?: {
    query(descriptor: { name: string; userVisibleOnly?: boolean }): Promise<{ state: string }>;
  };
  gpu?: { requestAdapter(): Promise<GpuAdapterLike | null> };
}

export interface WindowLike {
  isSecureContext?: boolean;
  matchMedia?(query: string): { matches: boolean };
}

interface GpuAdapterInfo {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
}

interface GpuAdapterLike {
  info?: GpuAdapterInfo;
  requestAdapterInfo?(): Promise<GpuAdapterInfo>;
}

export interface HighEntropyValues {
  platformVersion?: string;
  architecture?: string;
  bitness?: string;
  model?: string;
  formFactors?: string[];
  fullVersionList?: { brand: string; version: string }[];
}

export interface NavigatorHints {
  languages?: string[];
  webdriver?: boolean;
  cookiesEnabled?: boolean;
  secureContext?: boolean;
  standalone?: boolean;
  maxTouchPoints?: number;
}

export interface AsyncEnvironment {
  uaData?: HighEntropyValues;
  /** Web permission name → granted. A name the browser does not know is absent, never `false`. */
  permissions?: Record<string, boolean>;
  gpu?: { vendor?: string; renderer?: string; architecture?: string };
}

/**
 * The permissions worth a snapshot. Each one explains a recognisable class of failure (a denied camera, a blocked
 * notification, a clipboard refusal); none exposes data about the user, only the page's own grant.
 */
export const WEB_PERMISSIONS = [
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
] as const;

const HIGH_ENTROPY_HINTS = [
  'platformVersion',
  'architecture',
  'bitness',
  'model',
  'formFactors',
  'fullVersionList',
];

/** How long one source may take before it is given up on; a slow GPU adapter must not delay anything. */
const SOURCE_TIMEOUT_MS = 3000;

/** The architecture spelled as symbol files spell it (`arm64`, `x86_64`), from UA-CH's `architecture` + `bitness`. */
export function architectureOf(
  architecture: string | undefined,
  bitness: string | undefined,
): string | undefined {
  if (architecture !== 'arm' && architecture !== 'x86') return undefined;
  if (bitness === '64') return architecture === 'arm' ? 'arm64' : 'x86_64';
  return architecture;
}

/**
 * The OS version, preferring UA-CH over the user agent, which browsers freeze (macOS stays 10.15.7). Windows is the one
 * exception to "use it as given": its UA-CH value is NOT the marketing version — a major of 13 or more means Windows 11,
 * while the NT version in the user agent still says 10.
 */
export function preciseOsVersion(
  osType: string,
  platformVersion: string | undefined,
  parsed: string,
): string {
  if (platformVersion === undefined || platformVersion === '') return parsed;
  if (osType === 'windows') {
    const major = NumberParseInt(platformVersion, 10);
    if (NumberIsNaN(major)) return parsed;
    return major >= 13 ? '11' : parsed;
  }
  // `14.0.0` and `14` are the same Android; the user-agent parse says `14`, so one version is one string.
  const parts = platformVersion.split('.');
  while (parts.length > 1 && parts[parts.length - 1] === '0') parts.pop();
  return parts.join('.');
}

/** The full browser version from UA-CH's brand list: the browser's own brand first, then Chromium; never the GREASE entry. */
export function preciseBrowserVersion(
  browserType: string,
  list: { brand: string; version: string }[] | undefined,
): string | undefined {
  if (list === undefined) return undefined;
  const wanted = browserType.toLowerCase();
  const usable = list.filter((entry) => entry.version !== '');
  const own = usable.find((entry) => wanted !== '' && entry.brand.toLowerCase().includes(wanted));
  // The Chromium engine version stands in only for a Chromium-family browser: a user-agent switcher that claims Firefox
  // or Safari must not get a Chromium version stamped on it.
  const chromiumFamily = wanted !== 'firefox' && wanted !== 'safari';
  const chromium = chromiumFamily ? usable.find((entry) => entry.brand === 'Chromium') : undefined;
  return (own ?? chromium)?.version;
}

/** One read that a hostile getter cannot turn into a thrown error. */
function guarded<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function readNavigatorHints(
  nav: NavigatorLike = globalThis.navigator as NavigatorLike,
  win: WindowLike = globalThis as unknown as WindowLike,
): NavigatorHints {
  const hints: NavigatorHints = {};
  const rawLanguages = guarded(() => nav.languages);
  const languages = ArrayIsArray(rawLanguages)
    ? rawLanguages.filter((l): l is string => typeof l === 'string')
    : undefined;
  if (languages !== undefined && languages.length > 0) hints.languages = languages;
  const webdriver = guarded(() => nav.webdriver);
  if (typeof webdriver === 'boolean') hints.webdriver = webdriver;
  const cookies = guarded(() => nav.cookieEnabled);
  if (typeof cookies === 'boolean') hints.cookiesEnabled = cookies;
  const secure = guarded(() => win.isSecureContext);
  if (typeof secure === 'boolean') hints.secureContext = secure;
  const touch = guarded(() => nav.maxTouchPoints);
  if (typeof touch === 'number') hints.maxTouchPoints = touch;
  const standalone =
    guarded(() => nav.standalone) ??
    guarded(() => win.matchMedia?.('(display-mode: standalone)').matches);
  if (typeof standalone === 'boolean') hints.standalone = standalone;
  return hints;
}

/** Give a source `ms` to answer; a rejection, a throw or silence all yield undefined. */
async function within<T>(start: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      start(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readPermissions(
  nav: NavigatorLike,
  ms: number,
): Promise<Record<string, boolean> | undefined> {
  const permissions = guarded(() => nav.permissions);
  if (permissions === undefined) return undefined;
  const states = await Promise.all(
    WEB_PERMISSIONS.map(async (name) => {
      // Chromium rejects a push query that does not say so.
      const descriptor = name === 'push' ? { name, userVisibleOnly: true } : { name };
      const result = await within(() => permissions.query(descriptor), ms);
      return typeof result?.state === 'string'
        ? ([name, result.state === 'granted'] as const)
        : undefined;
    }),
  );
  const known = states.filter((entry) => entry !== undefined);
  return known.length === 0 ? undefined : ObjectFromEntries(known);
}

async function readGpu(nav: NavigatorLike, ms: number): Promise<AsyncEnvironment['gpu']> {
  const gpu = guarded(() => nav.gpu);
  if (gpu === undefined) return undefined;
  const info = await within(async () => {
    const adapter = await gpu.requestAdapter();
    return adapter?.info ?? (await adapter?.requestAdapterInfo?.());
  }, ms);
  if (typeof info !== 'object' || info === null) return undefined;
  const renderer = info.description || info.device || undefined;
  const result = {
    ...(info.vendor ? { vendor: info.vendor } : {}),
    ...(renderer !== undefined ? { renderer } : {}),
    ...(info.architecture ? { architecture: info.architecture } : {}),
  };
  return ObjectKeys(result).length === 0 ? undefined : result;
}

/** Which of the sources with a cost or a privacy weight to read. UA-CH is always read: versions, nothing about the user. */
export interface AsyncSources {
  /** UA-CH high-entropy values. Default true. */
  uaData?: boolean;
  /** Permission states. Default FALSE (opt-in). */
  permissions?: boolean;
  /** WebGPU adapter info. Default FALSE (opt-in). */
  gpu?: boolean;
}

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * UA-CH values come from the browser, or from an extension or polyfill that replaces it: keep only what has the documented
 * type, so a malformed value is dropped here instead of throwing later, inside report assembly.
 */
function normalizeHighEntropy(raw: unknown): HighEntropyValues | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  const result: HighEntropyValues = {};
  if (isString(value.platformVersion)) result.platformVersion = value.platformVersion;
  if (isString(value.architecture)) result.architecture = value.architecture;
  if (isString(value.bitness)) result.bitness = value.bitness;
  if (isString(value.model)) result.model = value.model;
  if (ArrayIsArray(value.formFactors)) result.formFactors = value.formFactors.filter(isString);
  if (ArrayIsArray(value.fullVersionList)) {
    result.fullVersionList = value.fullVersionList.filter(
      (entry): entry is { brand: string; version: string } =>
        typeof entry === 'object' &&
        entry !== null &&
        isString((entry as { brand?: unknown }).brand) &&
        isString((entry as { version?: unknown }).version),
    );
  }
  return ObjectKeys(result).length === 0 ? undefined : result;
}

export async function collectAsyncEnvironment(
  nav: NavigatorLike = globalThis.navigator as NavigatorLike,
  timeoutMs: number = SOURCE_TIMEOUT_MS,
  sources: AsyncSources = {},
): Promise<AsyncEnvironment> {
  const getHighEntropyValues = guarded(() => nav.userAgentData?.getHighEntropyValues);
  const [uaData, permissions, gpu] = await Promise.all([
    getHighEntropyValues === undefined || sources.uaData === false
      ? undefined
      : within(() => getHighEntropyValues.call(nav.userAgentData, HIGH_ENTROPY_HINTS), timeoutMs),
    sources.permissions === true ? readPermissions(nav, timeoutMs) : undefined,
    sources.gpu === true ? readGpu(nav, timeoutMs) : undefined,
  ]);
  const normalized = normalizeHighEntropy(uaData);
  return {
    ...(normalized !== undefined ? { uaData: normalized } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(gpu !== undefined ? { gpu } : {}),
  };
}

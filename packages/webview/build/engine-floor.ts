/**
 * The oldest engines the injectable bundle is built for, CHECKED (not run on real old engines) by (`engine-floor.test.ts`, the shipped-boot e2e's
 * floor realm, and `scan-floor.ts`, the syntax and builtin scan of the shipped scripts).
 *
 * - WebKit 15.0 is iOS 15.0 (the system WebView carries the OS's WebKit, so the iOS version IS the WebKit version): the oldest iOS
 *   the native hosts support.
 * - Chromium 91 (Android System WebView 91, May 2021) is the oldest Chromium esbuild accepts WITHOUT lowering `?.` into a ternary
 *   chain: before 91 it works around a V8 optional-chaining bug, which cost +9.4 KB raw / +2.2 KB gzip on this bundle. System WebView
 *   updates through Google Play, so a device older than 91 is one that has not been updated for years.
 *
 * The floor is a decision, not a build detail: README "Engine floor", `manifest.json`'s `engineFloor` and the esbuild target all derive
 * from this one object.
 */
export interface EngineFloor {
  /** Chromium (Android System WebView) major version. */
  chromium: number;
  /** WebKit (Safari / iOS WKWebView) version, `major.minor`. */
  webkit: string;
}

export const ENGINE_FLOOR: EngineFloor = { chromium: 91, webkit: '15.0' };

/** The esbuild `target` for a floor: `chrome91`, and `safari15` (esbuild reads a trailing `.0` as the major). */
export const esbuildTargets = (floor: EngineFloor): string[] => [
  `chrome${floor.chromium}`,
  `safari${floor.webkit.replace(/\.0$/, '')}`,
];

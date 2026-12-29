import { ObjectKeys } from '@bugsee/util';

// What the injected single-string script leaves out (#1044): system traces and the url trace, system events, HTTP-error
// detection. The options stay accepted, a host's and an app's alike; asking for one of them is said once.

/** The launch options that are a request only when `true`. */
const ASKED_BY_TRUE = [
  'captureSystemTraces',
  'captureSystemEvents',
  'detectHttpErrors',
  'captureUrl',
  'captureUserIdle',
] as const;
/**
 * Reports what this launch asks for and the script does not have. Returns the check for a `control.config.capture` map: a
 * switch turned on there is a request too, unless the launch had it off (then no message could turn it on).
 */
export function reportAbsentFeatures(
  options: object,
  report: (error: Error) => void,
): (capture: unknown) => void {
  const given = options as Record<string, unknown>;
  const told: Record<string, true> = {};
  const tell = (names: readonly string[]): void => {
    const news = names.filter((name) => told[name] !== true);
    if (news.length === 0) return;
    for (let i = 0; i < news.length; i += 1) told[news[i] as string] = true;
    report(
      new Error(
        `Bugsee: the injected WebView script does not include ${news.join(', ')}; ignored.`,
      ),
    );
  };
  tell([
    ...ASKED_BY_TRUE.filter((name) => given[name] === true),
    // a hook for the url trace: asked for only as a function, and not when the launch turned that trace off
    ...(typeof given.urlSanitizer === 'function' && given.captureUrl !== false
      ? ['urlSanitizer']
      : []),
  ]);
  return (capture) => {
    if (typeof capture !== 'object' || capture === null) return;
    const map = capture as Record<string, unknown>;
    tell(
      ObjectKeys(map).filter(
        (name) =>
          (name === 'captureSystemTraces' || name === 'captureSystemEvents') &&
          map[name] === true &&
          given[name] !== false,
      ),
    );
  };
}

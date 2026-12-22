import { hostRead } from './host-global';

/**
 * Whether the canvas snapshot worker CANNOT be built on this page, so snapshot canvas has to stay off (#545, #576). The recorder
 * builds that worker from a `blob:` (then `data:`) URL, a Trusted Types sink: on a page that enforces
 * `require-trusted-types-for 'script'` it passes the URL through the application's `trustedTypesPolicy` if one was given, else
 * through its own private policy `bugsee-rrweb`, and only a page that refuses both (a `trusted-types` allowlist without that name
 * and no working app policy, with a `default` policy that also refuses the plain string; a `default` policy alone does not matter
 * while `bugsee-rrweb` is allowed, the engine never gives it a `TrustedScriptURL`) loses the worker; the constructor then throws and the whole recorder
 * fails to start. `fps: 'all'` builds no worker and is unaffected.
 *
 * `canBuild` is the recorder's own probe (`record.canBuildCanvasWorker`, which builds the REAL worker through that same path and
 * terminates it), so the answer is the one the recording will get, and the named policy it creates is the one the recording
 * reuses (a second `createPolicy('bugsee-rrweb')` is refused as a duplicate on a page whose `trusted-types` directive lacks `'allow-duplicates'`, so the SDK never creates the policy itself).
 * A page whose window has no `trustedTypes` is never probed (nothing can refuse a string there). Every other page (all current
 * engines expose it, policy or not) gets one short-lived real canvas worker (the recorder's own, built through `record.canBuildCanvasWorker`, terminated at once), and may see violation reports of the kind the recorder's own
 * worker would raise: `securitypolicyviolation`, the SDK's own `csp.violation` breadcrumb, and a report to the site's endpoint, if
 * any (a refused policy name, then the two string attempts; a `worker-src`/`script-src` CSP under Chromium/WebKit; a report-only
 * policy). The probe runs against the GLOBAL, whatever `options.window` is. A probe that throws counts as a refusal.
 */
export function canvasWorkerBlocked(
  win: object | undefined,
  canBuild: () => boolean,
  onError?: (error: unknown) => void,
): boolean {
  if (win === undefined) return false;
  if (hostRead(() => (win as { trustedTypes?: unknown }).trustedTypes, onError) == null) {
    return false;
  }
  try {
    return !canBuild();
  } catch {
    return true;
  }
}

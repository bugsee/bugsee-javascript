import { hostRead } from './host-global';

interface ProbeHost {
  trustedTypes?: unknown;
  Blob?: new (parts: unknown[]) => unknown;
  URL?: { createObjectURL(b: unknown): string; revokeObjectURL(u: string): void };
  Worker?: new (url: string) => { terminate(): void };
}

/**
 * Whether this page's Trusted Types policy refuses a STRING as a Worker script URL (`require-trusted-types-for 'script'`
 * with no default policy that accepts it). The canvas snapshot mode's image-bitmap worker is built by the vendored rrweb
 * recorder with `new Worker(<string>)`, a TrustedScriptURL sink: on such a page the construction throws and the whole
 * recorder fails to start (#545). `fps: 'all'` builds no worker and is unaffected.
 *
 * Probed with the REAL sink (a default policy is told the sink name and may answer differently per sink): a `Worker` built from
 * a real same-origin, empty `blob:` URL (shaped like the recorder's own, so an origin-checking default policy answers as it would
 * for the real worker), terminated at once. A synchronous throw from the constructor counts as a refusal (a `TypeError` for a policy that returns null, the policy's own error
 * otherwise). A page whose window has
 * no `trustedTypes` is never probed; every other page (all current engines expose it, policy or not) gets a short-lived empty worker,
 * and may see an extra (duplicate) violation of the kind the recorder's own worker would raise: two refusals (blob: then data:) on an enforcing page, a `worker-src` violation under a `worker-src` or
 * `script-src` CSP (Chromium/WebKit), one under a report-only Trusted Types policy; each is a
 * `securitypolicyviolation`, the SDK's own `csp.violation` breadcrumb, and a report to the site's endpoint, if any. The probe
 * runs against the GLOBAL (the recorder's `new Worker` and `self.URL` are bare globals), whatever `options.window` is.
 */
export function scriptUrlStringsBlocked(
  win: object | undefined,
  onError?: (error: unknown) => void,
): boolean {
  if (win === undefined) return false;
  const host = win as ProbeHost;
  if (hostRead(() => host.trustedTypes, onError) == null) return false;
  const parts = hostRead(() => ({ B: host.Blob, U: host.URL, W: host.Worker }), onError);
  if (parts?.W === undefined) return false;
  const { B, U, W } = parts;
  // No blob URL (no Blob / URL, or building it throws) is not a pass: the recorder then goes straight to its `data:` fallback.
  const url =
    B !== undefined && U !== undefined
      ? hostRead(() => U.createObjectURL(new B([])), onError)
      : undefined;
  // Like the recorder: the `blob:` URL first, then its `data:` fallback; refused only when BOTH are (a policy may tell the two apart).
  const tryWorker = (src: string): boolean => {
    try {
      const worker = new W(src);
      hostRead(() => worker.terminate(), onError);
      return true;
    } catch {
      // ANY synchronous throw is a refusal: a default policy that throws (a plain `Error`, say) has that exact error rethrown by the
      // constructor. A `worker-src` CSP block is not synchronous (an async `error` event), so it never lands here.
      return false;
    }
  };
  try {
    return !(
      (url !== undefined && tryWorker(url)) ||
      tryWorker('data:text/javascript;charset=utf-8,')
    );
  } finally {
    if (url !== undefined && U !== undefined) hostRead(() => U.revokeObjectURL(url), onError);
  }
}

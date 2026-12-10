import { REDACTED, sanitizeErrorMessage } from '@bugsee/protocol';

// An HTTP reason phrase is chosen by the SERVER, and a server (or a proxy's error page) can put the user in it
// (`Unknown user alice@example.com`). `sanitizeErrorMessage` redacts URLs, credentials and secret shapes but not
// an e-mail address, so this adds that for the status text. The lookbehind anchors a match to the start of a run
// (no whitespace or delimiter before it), which keeps the scan linear. The domain's last label is alphabetic with
// 2+ letters, so `react@18.2.0` and `b@c.d` are not addresses. Same rule as the route sanitizer's e-mail match.
const EMAIL =
  /(?<![^\s@<>()[\]"',;:])[^\s@<>()[\]"',;:]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

/** An HTTP status text with secrets and e-mail addresses redacted. */
export function sanitizeStatusText(value: string): string {
  return sanitizeErrorMessage(value).replace(EMAIL, REDACTED);
}

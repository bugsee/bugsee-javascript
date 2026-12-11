import { REDACTED } from './sensitive';

/**
 * An e-mail address, the ONE rule for the whole SDK (a route segment, an HTTP reason phrase, a close reason, a crash reason): a local
 * part, `@` or `%40` (as a router leaves it), then a domain whose LAST label is alphabetic with 2+ letters (any script), so
 * `react@18.2.0`, `pkg@1.2.3` and `b@c.d` are not addresses. The lookbehind anchors a match to the start of a run (after whitespace or
 * one of `/ @ : ? # , ; < > ( ) [ ] " '`), which keeps it linear (unanchored, every start offset rescanned the run: 170 ms at 8192
 * characters) and lets `a@b.com,c@d.org` match both. Known limit: `logo@2x.png` has an alphabetic extension and is redacted. `/@handle`
 * and `/:name@:domain` have none. GLOBAL: use it with `replace`, never with `test` (its `lastIndex` is state).
 */
export const EMAIL_ADDRESS =
  /(?<![^\s/@:?#,;<>()[\]"'])[^\s/@:?#,;<>()[\]"']+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

/**
 * A URL's `scheme://authority` (`https://alice:%3Credacted%3E@host.example.com`): protected, because the marker `sanitizeUrl` leaves in
 * userinfo reads as an address and redacting it would eat the host. Only the authority: an address in a URL's path or query, or glued
 * to a URL, is still an address. The lookbehind starts a scheme at the start of a run only (linear, like the address pattern).
 */
const URL_AUTHORITY = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/?#]*/;
const PROTECTED_OR_ADDRESS = new RegExp(`(${URL_AUTHORITY.source})|${EMAIL_ADDRESS.source}`, 'gu');

/** `text` with every e-mail address replaced by `replacement` (the SDK's redaction marker by default), a URL's authority left alone. */
export function redactEmails(text: string, replacement: string = REDACTED): string {
  return text.replace(PROTECTED_OR_ADDRESS, (match, url?: string) =>
    url === undefined ? replacement : match,
  );
}

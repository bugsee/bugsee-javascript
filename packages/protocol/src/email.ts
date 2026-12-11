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
 * `text` with every e-mail address replaced by `replacement` (the SDK's redaction marker by default). A whitespace-delimited token that
 * holds `://` is a URL and is left alone: its credentials are `sanitizeUrl`'s, and the marker it leaves in userinfo
 * (`http://alice:%3Credacted%3E@host.example.com`) reads as an address, so redacting it here would eat the host.
 */
export function redactEmails(text: string, replacement: string = REDACTED): string {
  return text.replace(/\S+/g, (token) =>
    token.includes('://') ? token : token.replace(EMAIL_ADDRESS, replacement),
  );
}

import { REDACTED } from './sensitive';

/**
 * An e-mail address, the ONE rule for the whole SDK (a route segment, an HTTP reason phrase, a close reason, a crash reason): a local
 * part, then `@`, `%40` (as a router leaves it) or `%2540` (that `%40` encoded once more, in a URL carried in a query value), then a
 * domain whose LAST label is alphabetic with 2+ letters (any script), so `react@18.2.0`, `pkg@1.2.3` and `b@c.d` are not addresses.
 * Known limits, none of them widened on purpose: a third level (`%252540`), the spelled-out `%25%34%30`, an encoded dot (`%2E`,
 * `%252E`) and a full-width `＠` are not read as an address. `=` and `&` stay INSIDE the local part (both are legal in an address), so
 * `?u=a%40x.com` loses its key with the address: it fails closed. The lookbehind anchors a match to the start of a run (after
 * whitespace or one of `/ @ : ? # , ; < > ( ) [ ] " '`), which keeps it linear (unanchored, every start offset rescanned the run: 170 ms at 8192
 * characters) and lets `a@b.com,c@d.org` match both. Known limit: `logo@2x.png` has an alphabetic extension and is redacted. `/@handle`
 * and `/:name@:domain` have none. GLOBAL: use it with `replace`, never with `test` (its `lastIndex` is state).
 */
export const EMAIL_ADDRESS =
  /(?<![^\s/@:?#,;<>()[\]"'])[^\s/@:?#,;<>()[\]"']+(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

/**
 * The e-mail rule for a ROUTE (`screen-names.ts`): the same address, but a local part runs from the previous whitespace, `/`, `@`, `:`,
 * `?` or `#` and takes any other character, `(`, `[`, `'` and `,` included (`/u/john(work)@example.com`, `/u/o'brien@example.com`),
 * so the whole segment goes, not the tail after a punctuation mark. GLOBAL, like {@link EMAIL_ADDRESS}.
 */
export const ROUTE_EMAIL_ADDRESS =
  /(?<![^\s/@:?#])[^\s/@:?#]+(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;

/**
 * What `sanitizeUrl` leaves where a URL's password was (`https://alice:%3Credacted%3E@host.example.com`) followed by the host: it reads as
 * an address (`%3Credacted%3E@host.example.com`), and redacting it would eat the host. Only THAT: a user name that is an address
 * (`ftp://bob@corp.io:%3Credacted%3E@files.corp.io`) is still redacted, as is one glued to or inside a URL.
 */
const PASSWORD_MARKER_AND_HOST = /%3Credacted%3E@[\p{L}\p{N}.-]+/u;
const PROTECTED_OR_ADDRESS = new RegExp(
  `(${PASSWORD_MARKER_AND_HOST.source})|${EMAIL_ADDRESS.source}`,
  'gu',
);

/** `text` with every e-mail address replaced by `replacement` (the SDK's redaction marker by default), a redacted password's host left alone. */
export function redactEmails(text: string, replacement: string = REDACTED): string {
  return text.replace(PROTECTED_OR_ADDRESS, (match, kept?: string) =>
    kept === undefined ? replacement : match,
  );
}

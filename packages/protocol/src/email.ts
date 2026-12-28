import { ReflectConstruct } from '@bugsee/util';
import { REDACTED } from './sensitive';

// The rules are built at their first use, not at load: building their Unicode classes costs milliseconds of every start-up on a phone,
// and only a text holding `@` or `%` can hold an address (`ADDRESS_REST` requires `@`, `%40` or `%2540`, and no flag folds case).
const NativeRegExp = RegExp; // as at load: a replacement the page makes later does not reach the rules
const lazyRule = (pattern: string): (() => RegExp) => {
  let rule: RegExp | undefined;
  return () => (rule ??= ReflectConstruct(NativeRegExp, [pattern, 'gu']) as RegExp);
};
// By index, not by a String method: one that a library had broken before this module loaded would let an address through.
const mayHoldAddress = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '@' || text[i] === '%') return true;
  }
  return false;
};

// The characters an address's local part can neither contain nor start after, as the inside of a character class.
const EMAIL_BOUNDARY = String.raw`\s/@:?#,;<>()[\]"'`;
const ROUTE_BOUNDARY = String.raw`\s/@:?#`;
// What follows the local part: the `@` (or its encodings), a domain whose LAST label is 2+ letters, and no further domain character.
const ADDRESS_REST = String.raw`(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])`;

/**
 * An e-mail address, the ONE rule for the whole SDK (a route segment, an HTTP reason phrase, a close reason, a crash reason): a local
 * part, then `@`, `%40` (as a router leaves it) or `%2540` (that `%40` encoded once more, in a URL carried in a query value), then a
 * domain whose LAST label is alphabetic with 2+ letters (any script), so `react@18.2.0`, `pkg@1.2.3` and `b@c.d` are not addresses.
 * Known limits, none of them widened on purpose: a third level (`%252540`), the spelled-out `%25%34%30`, an encoded dot (`%2E`,
 * `%252E`) and a full-width `＠` are not read as an address. `=` and `&` stay INSIDE the local part (both are legal in an address), so
 * `?u=a%40x.com` loses its key with the address: it fails closed. The pattern anchors a match to the start of a run (the start of the text, or after
 * whitespace or one of `/ @ : ? # , ; < > ( ) [ ] " '`: that one character is GROUP 1, so a match starts with it, and group 2 is the address;
 * it was a lookbehind, which WebKit before 16.4 cannot parse), which keeps it linear (unanchored, every start offset rescanned the run: 170 ms at 8192
 * characters) and lets `a@b.com,c@d.org` match both (the boundary character is never part of the address before it, which ends on a letter). Known limit: `logo@2x.png` has an alphabetic extension and is redacted. `/@handle`
 * and `/:name@:domain` have none. GLOBAL: use it with `replace` (give the boundary back: group 1), never with `test` (its `lastIndex` is state).
 */
export const emailAddress = lazyRule(
  `(^|[${EMAIL_BOUNDARY}])([^${EMAIL_BOUNDARY}]+${ADDRESS_REST})`,
);

/**
 * The e-mail rule for a ROUTE (`screen-names.ts`): the same address, but a local part runs from the previous whitespace, `/`, `@`, `:`,
 * `?` or `#` and takes any other character, `(`, `[`, `'` and `,` included (`/u/john(work)@example.com`, `/u/o'brien@example.com`),
 * so the whole segment goes, not the tail after a punctuation mark. GLOBAL, like {@link emailAddress}.
 */
export const routeEmailAddress = lazyRule(
  `(^|[${ROUTE_BOUNDARY}])([^${ROUTE_BOUNDARY}]+${ADDRESS_REST})`,
);

/** `text` with every address {@link routeEmailAddress} finds replaced by `replacement`; the boundary character stays. */
export const replaceRouteEmails = (text: string, replacement: string): string =>
  mayHoldAddress(text)
    ? text.replace(routeEmailAddress(), (_match, before: string) => before + replacement)
    : text;

/**
 * What `sanitizeUrl` leaves where a URL's password was (`https://alice:%3Credacted%3E@host.example.com`) followed by the host: it reads as
 * an address (`%3Credacted%3E@host.example.com`), and redacting it would eat the host. Only THAT: a user name that is an address
 * (`ftp://bob@corp.io:%3Credacted%3E@files.corp.io`) is still redacted, as is one glued to or inside a URL.
 */
const PASSWORD_MARKER_AND_HOST = String.raw`%3Credacted%3E@[\p{L}\p{N}.-]+`;
// The marker wins at its own position, as it did when the address rule looked behind instead of consuming the boundary character: so the
// address alternative may not START (after its boundary character) where a marker starts.
const protectedOrAddress = lazyRule(
  `(${PASSWORD_MARKER_AND_HOST})|(^|[${EMAIL_BOUNDARY}])(?!${PASSWORD_MARKER_AND_HOST})([^${EMAIL_BOUNDARY}]+${ADDRESS_REST})`,
);

/** `text` with every e-mail address replaced by `replacement` (the SDK's redaction marker by default), a redacted password's host left alone. */
export function redactEmails(text: string, replacement: string = REDACTED): string {
  if (!mayHoldAddress(text)) return text;
  return text.replace(protectedOrAddress(), (match, kept?: string, before?: string) =>
    kept === undefined ? (before as string) + replacement : match,
  );
}

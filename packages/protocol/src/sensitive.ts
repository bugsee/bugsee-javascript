// Sanitizer denylists + redaction tokens. The tokens are byte-identical to mobile
// so server-side dedup stays consistent. Headers match case-insensitively but EXACTLY; body/query
// keys match case-insensitively by SUBSTRING (privacy-conservative; deliberately catches e.g.
// `userPassword`, `oauth_token`).

export const REDACTED = '<redacted>';
export const REDACTED_URL_ENCODED = '%3Credacted%3E';

/** Header names (lowercased) redacted by exact, case-insensitive match. */
export const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-forwarded-for',
  'x-real-ip',
  'authentication',
  'x-amz-security-token',
  'x-amz-credential',
  'x-amz-signature',
  'x-goog-api-key',
  'x-goog-iam-authorization-token',
  'x-vault-token',
  'x-vault-wrap-ttl',
  'x-forwarded-authorization',
  'x-original-authorization',
  'proxy-cookie',
  'x-shopify-access-token',
  'x-clerk-session-token',
  'x-supabase-auth',
  'x-okapi-token',
  'x-ms-token-aad-access-token',
  'x-ms-token-aad-id-token',
  'x-ms-token-aad-refresh-token',
]);

/** Substrings (lowercased) that mark a body/query key as sensitive (case-insensitive substring). */
export const SENSITIVE_KEY_SUBSTRINGS: readonly string[] = [
  'password',
  'passwd',
  'pass',
  'secret',
  'client_secret',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'api_key',
  'apikey',
  'authorization',
  'credit_card',
  'creditcard',
  'card_number',
  'cardnumber',
  'cvv',
  'cvc',
  'cvv2',
  'ssn',
  'social_security',
  'pin',
  'private_key',
  'privatekey',
  'jwt',
  'bearer',
  'bearer_token',
  'auth',
  'creds',
  'credentials',
  'session_token',
  'sessionid',
  'phpsessid',
  'jsessionid',
  'connect.sid',
  'csrf',
  'csrf_token',
  '_csrf',
  'xsrf_token',
  'code_verifier',
  'client_assertion',
  'signature',
  'hmac',
  'mfa_token',
  'otp',
  'totp',
  'routing_number',
  'account_number',
  'iban',
  'swift',
  'bank_account',
  'dob',
  'date_of_birth',
  'passport',
  'passport_number',
  'national_id',
  'tax_id',
  'ein',
];

/** True if `name` is a sensitive header (case-insensitive exact match). */
export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADERS.has(name.toLowerCase());
}

/**
 * Strip what separates the words in a key, so a spelling cannot decide whether a secret ships.
 *
 * The denylist carries `api_key` and `apikey` but never `api-key`, so `{"x-api-key": "sk_live_…"}` in
 * a JSON BODY went to the wire in plaintext while `{"apiKey": "…"}` beside it was redacted. That is
 * how a proxied request, a webhook payload or a captured config object spells it, and a hyphen is not
 * a thing a privacy rule should turn on.
 *
 * Normalising once beats adding a hyphenated twin to all 59 entries: one rule instead of a list that
 * has to be edited in pairs for ever, and it covers `.` and space spellings at the same time.
 */
export function normalizeKey(name: string): string {
  return name.toLowerCase().replace(/[-_.\s]/g, '');
}

/**
 * The denylist, normalised ONCE. `isSensitiveKey` used to re-normalise every entry (a lowercase plus a regex
 * replace, ~60 times) on every call, ~4 us per key, and it now runs per NESTED key of a span attribute.
 * Lazy, so the list is read after its declaration regardless of where this function is called from.
 */
let normalizedSubstrings: string[] | undefined;
const NORMALIZED_KEY_SUBSTRINGS = (): string[] =>
  (normalizedSubstrings ??= SENSITIVE_KEY_SUBSTRINGS.map(normalizeKey));

/**
 * True if `name` is a sensitive body/query key.
 *
 * TWO rules, because they carry different risks:
 *
 * - the SUBSTRING denylist, matched separator-insensitively. Deliberately broad — `userPassword` and
 *   `oauth_token` must match — and it over-redacts by design (`author` contains `auth`).
 * - the exact HEADER names, matched exactly. Header-shaped keys appear in bodies constantly, and the
 *   ones with no substring twin (`cookie`, `set-cookie`, `x-real-ip`) would otherwise be missed. They
 *   are NOT folded into the substring list: as a substring, `cookie` would flag `cookieConsent` and
 *   `cookie_banner_shown`, which are ordinary analytics keys. Exact matching costs no false positives.
 */
export function isSensitiveKey(name: string): boolean {
  const normalized = normalizeKey(name);
  if (NORMALIZED_KEY_SUBSTRINGS().some((sub) => normalized.includes(sub))) {
    return true;
  }
  return isSensitiveHeader(name);
}

/**
 * A key as the URL-parameter test compares it: a form `+` is a space, leading/trailing whitespace and quotes are
 * dropped, and ONE trailing `[...]` group is dropped (`code[]`, `code[0]`). Index scans, not
 * `/^[\s"']+|[\s"']+$/` and `/\[[^\]]*\]$/`: those rescan from every position of a run (a key is up to 8192
 * characters, ~35 ms for 8000 `[`).
 */
const isKeyBlank = (char: string): boolean => char === '"' || char === "'" || /\s/.test(char);

export function plainKey(raw: string): string {
  return keyParts(raw).base;
}

/**
 * A key without its trailing bracket group: `base` (`code[]`, `code[0]` -> `code`).
 */
function keyParts(raw: string): { base: string } {
  const key = raw.replace(/\+/g, ' ');
  let start = 0;
  let end = key.length;
  while (start < end && isKeyBlank(key[start] as string)) start += 1;
  while (end > start && isKeyBlank(key[end - 1] as string)) end -= 1;
  if (end > start && key[end - 1] === ']') {
    // the LEFTMOST `[` after the previous `]` opens the group that this final `]` closes
    let open = -1;
    for (let index = end - 2; index >= start && key[index] !== ']'; index -= 1) {
      if (key[index] === '[') open = index;
    }
    if (open >= 0) {
      return { base: key.slice(start, open) };
    }
  }
  return { base: key.slice(start, end) };
}

/**
 * URL/form-parameter names that are credentials ONLY when they are the WHOLE name (normalised by
 * {@link normalizeKey}), never as substrings.
 *
 * `code` is the OAuth/OIDC authorization code (`/callback?code=…`, `#code=…` in hybrid flows) and `key` is the
 * API key every Google/Maps/Firebase-style endpoint takes (`?key=AIza…`). A SUBSTRING rule would redact
 * `keyword`, `sortKey`, `statusCode`, `countryCode`, `zipcode`, `barcode`, `encoding` and `cacheKey`, which are
 * useful, harmless data, so these two are matched exactly (`x-key` / `x-code` too, like `x-api-key`). `sig` is the
 * Azure SAS / presigned-URL signature (`?sig=…`): too short for the substring list (`sig` would eat `signal`, `design`).
 */
export const SENSITIVE_URL_KEYS: ReadonlySet<string> = new Set([
  'code',
  'key',
  'xkey',
  'xcode',
  'sig',
]);

/**
 * Words (one or more in a row: `shared_access_key`, `email_verification_code`) that, in front of `key` / `code`, make the
 * name a credential: `access_key`, `signing-key`,
 * `Ocp-Apim-Subscription-Key`, `device_code`. A CLOSED list matched against the whole normalised name — adding
 * a word is a deliberate privacy decision, and a generic `*key` / `*code` rule is what the exact set above
 * exists to avoid. Privacy-conservative: a word is in unless the thing is clearly public or not a credential, so `app`
 * is IN (3scale's `app_key` and Laravel's `APP_KEY` are secrets; Pusher's is merely redacted too). Words that are NOT
 * credentials are left out on purpose: `public`, `site`, `cache`, `sort`, `idempotency`, `primary`, `partition`,
 * `status`, `country`, `lang`, `zip`, `promo`, `coupon`, `referral`, `error`, `tracking`, `phone` (a dialing code).
 *
 * Overlaps with {@link SENSITIVE_KEY_SUBSTRINGS} (`secret`, `api`, `private`, `auth`, `otp`) are not repeated.
 *
 * The two lists and the pattern are exported for the pattern's test only.
 */
export const SECRET_KEY_WORDS = [
  'access',
  'account',
  'admin',
  'app',
  'application',
  'client',
  'consumer',
  'decryption',
  'deploy',
  'deployment',
  'device',
  'encryption',
  'license',
  'licence',
  'master',
  'ocpapimsubscription',
  'root',
  'sas',
  'service',
  'session',
  'shared',
  'signing',
  'sign',
  'storage',
  'subscription',
  'user',
];
export const SECRET_CODE_WORDS = [
  'access',
  'activation',
  'backup',
  'client',
  'confirmation',
  'device',
  'email',
  'invite',
  'license',
  'licence',
  'login',
  'magic',
  'mfa',
  'onetime',
  'oob',
  'pairing',
  'recovery',
  'reset',
  'security',
  'sms',
  'tfa',
  'twofactor',
  '2fa',
  'user',
  'verification',
  'verify',
];
/** Optional vendor prefixes: `X-Access-Key`, `AWSAccessKeyId`. */
export const SECRET_COMPOUND = new RegExp(
  `^(?:x|aws|amz)?(?:(?:${SECRET_KEY_WORDS.join('|')})+key(?:id)?|(?:${SECRET_CODE_WORDS.join('|')})+code)$`,
);
/** No credential name is longer; the cap also bounds the repetition above on a hostile 8 KB key. */
const MAX_COMPOUND_LENGTH = 48;

/**
 * True if `name` is a sensitive URL/form PARAMETER name: everything {@link isSensitiveKey} catches, plus the exact
 * names `code` / `key` and the closed compound list ({@link SECRET_KEY_WORDS}, {@link SECRET_CODE_WORDS}).
 *
 * Kept apart from `isSensitiveKey` on purpose: that one also guards JSON bodies, span attributes and captured
 * local variables, where `key` (a loop variable, a map entry) and `code` (`{"code":404}`) are ordinary data and
 * redacting them would gut the capture. In a URL or a form body the same names are conventional credentials.
 */
export function isSensitiveUrlKey(name: string): boolean {
  const { base } = keyParts(name);
  if (isSensitiveUrlName(normalizeKey(base)) || isSensitiveKey(name)) {
    return true;
  }
  // a dot-qualified name (`a.code`, `session.key`) is the last segment's credential
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && isSensitiveUrlName(normalizeKey(base.slice(dot + 1)))) {
    return true;
  }
  return bracketNames(name).some((part) => isSensitiveUrlName(normalizeKey(part)));
}

/**
 * EVERY name a bracketed key carries: the head before the first `[` and the inside of each `[...]` group
 * (`x[code][]`, `code[0][]`, `a[code][0]` -> `code` is one of them). One forward pass, no regex.
 */
function bracketNames(raw: string): string[] {
  const key = raw.replace(/\+/g, ' ');
  const names: string[] = [];
  let open = -1;
  let head = true;
  const from = 0;
  for (let index = 0; index < key.length; index += 1) {
    const char = key[index];
    if (char === '[' && open < 0) {
      if (head) names.push(key.slice(from, index).trim());
      head = false;
      open = index;
    } else if (char === ']' && open >= 0) {
      names.push(key.slice(open + 1, index).trim());
      open = -1;
    }
  }
  if (head) names.push(key.trim());
  return names.filter((name) => name !== '');
}

/**
 * True if `name` is one of the URL credential NAMES themselves (the exact `code` / `key` / `sig` set and the closed compound list),
 * WITHOUT the substring denylist: for header names, where `Upgrade-Insecure-Requests` or `WWW-Authenticate` must not be caught.
 */
export const isUrlCredentialName = (name: string): boolean =>
  isSensitiveUrlName(normalizeKey(name));

const isSensitiveUrlName = (normalized: string): boolean =>
  SENSITIVE_URL_KEYS.has(normalized) ||
  (normalized.length <= MAX_COMPOUND_LENGTH &&
    // the only endings {@link SECRET_COMPOUND} can match, tested first so a cold page does not compile it for every `?v=1` (#1044)
    (normalized.endsWith('key') || normalized.endsWith('keyid') || normalized.endsWith('code')) &&
    SECRET_COMPOUND.test(normalized));

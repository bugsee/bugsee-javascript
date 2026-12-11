import { describe, expect, it } from 'vitest';
import {
  isSensitiveHeader,
  isSensitiveKey,
  isSensitiveUrlKey,
  REDACTED,
  REDACTED_URL_ENCODED,
} from './index';
import { plainKey } from './sensitive';

describe('redaction tokens', () => {
  it('match the mobile wire contract byte-for-byte', () => {
    expect(REDACTED).toBe('<redacted>');
    expect(REDACTED_URL_ENCODED).toBe('%3Credacted%3E');
  });
});

describe('isSensitiveHeader (case-insensitive exact match)', () => {
  it.each([
    'authorization',
    'Authorization', // case-insensitive
    'Cookie',
    'Set-Cookie',
    'x-api-key',
    'X-Amz-Security-Token',
    'proxy-authorization',
    'x-ms-token-aad-refresh-token',
  ])('flags %s', (name) => {
    expect(isSensitiveHeader(name)).toBe(true);
  });

  it.each([
    'content-type',
    'accept',
    'user-agent',
    'x-authorization-extra', // trailing-edge: exact match only, not a substring match
    'extra-authorization', // leading-edge: likewise not matched
  ])('does not flag %s', (name) => {
    expect(isSensitiveHeader(name)).toBe(false);
  });
});

describe('isSensitiveKey (case-insensitive substring match)', () => {
  it.each([
    'PASSWORD', // case-insensitive
    'userPassword', // substring
    'access_token', // contains "token"
    'creditCard', // -> creditcard
  ])('flags %s', (name) => {
    expect(isSensitiveKey(name)).toBe(true);
  });

  // Every independently-matched denylist entry (one whose match is not subsumed by a shorter entry)
  // is pinned here: deleting it from SENSITIVE_KEY_SUBSTRINGS would flip this assertion. Subsumed
  // superstrings (e.g. `password`/`access_token`, retained to mirror the mobile contract) are
  // covered transitively by their shorter substring (`pass`/`token`).
  it.each([
    'pass',
    'secret',
    'token',
    'api_key',
    'apikey',
    'credit_card',
    'creditcard',
    'card_number',
    'cardnumber',
    'cvv',
    'cvc',
    'ssn',
    'social_security',
    'pin',
    'private_key',
    'privatekey',
    'jwt',
    'bearer',
    'auth',
    'creds',
    'credentials',
    'sessionid',
    'phpsessid',
    'connect.sid',
    'csrf',
    'code_verifier',
    'client_assertion',
    'signature',
    'hmac',
    'otp',
    'routing_number',
    'account_number',
    'iban',
    'swift',
    'bank_account',
    'dob',
    'date_of_birth',
    'national_id',
    'tax_id',
    'ein',
  ])('flags the denylisted key %s', (name) => {
    expect(isSensitiveKey(name)).toBe(true);
  });

  it.each(['username', 'email', 'firstName', 'quantity', 'id'])('does not flag %s', (name) => {
    expect(isSensitiveKey(name)).toBe(false);
  });

  // A header-shaped key inside a JSON BODY. This is how a proxied request, a webhook payload or a
  // captured config object carries one, and the denylist only had the underscore spellings — `api_key`
  // and `apikey`, never `api-key` — so the separator alone was deciding whether a live credential
  // shipped. Matching is now separator-insensitive rather than gaining a hyphenated twin for all 59
  // entries, which is a list that would drift.
  it.each([
    'x-api-key',
    'api-key',
    'X-API-KEY',
    'x-goog-api-key',
    'access-token',
    'refresh-token',
    'client-secret',
    'private-key',
    'auth-token',
    'card-number',
    'x-auth-token',
  ])('flags the hyphenated spelling %s', (name) => {
    expect(isSensitiveKey(name)).toBe(true);
  });

  it.each([
    'api.key',
    'api key',
    'API_Key',
    'x_api_key',
  ])('flags %s — the separator is never what decides', (name) => {
    expect(isSensitiveKey(name)).toBe(true);
  });

  // Normalisation may remove SEPARATORS and nothing else. Stripping any letter would still pass every
  // test above — both the key and the denylist entry are normalised the same way, so `api_key` and
  // `x-api-key` keep matching — while quietly collapsing distinct words together: drop `a` and `auth`
  // becomes `uth`, which `south` contains. A mutation doing exactly that survived until these existed.
  it.each([
    'south',
    'mouth',
    'youth',
  ])('does not flag %s — normalisation removes separators, never letters', (name) => {
    expect(isSensitiveKey(name)).toBe(false);
  });

  // Exact header names with no substring twin. `cookie` is deliberately NOT a substring entry: as one
  // it would flag `cookieConsent` and `cookie_banner_shown`, which are ordinary analytics keys. The
  // header list matches exactly, so consulting it costs no false positives.
  it.each([
    'cookie',
    'set-cookie',
    'proxy-authorization',
    'x-vault-token',
    'x-real-ip',
  ])('flags the exact header name %s when it appears as a body key', (name) => {
    expect(isSensitiveKey(name)).toBe(true);
  });

  it.each([
    'cookieConsent',
    'cookie_banner_shown',
    'cookies_accepted',
  ])('does not flag %s — an exact header name is not a substring rule', (name) => {
    expect(isSensitiveKey(name)).toBe(false);
  });
});

describe('isSensitiveUrlKey (URL / form parameter names)', () => {
  it.each([
    'code',
    'key',
    'Key',
    'CODE',
    'code[]',
    'code[0]',
    '+code',
    ' "key" ',
    // closed compound list: <credential word> + key
    'access_key',
    'accessKey',
    'AWSAccessKeyId',
    'aws_access_key_id',
    'X-Access-Key',
    'Ocp-Apim-Subscription-Key',
    'subscription-key',
    'signing_key',
    'client_key',
    'license_key',
    'licence_key',
    'encryption_key',
    'decryption_key',
    'master_key',
    'service_key',
    'shared_access_key',
    'SharedAccessKey',
    'account_key',
    'storage_key',
    'admin_key',
    'root_key',
    'deploy_key',
    // closed compound list: <credential word> + code
    'device_code',
    'user_code',
    'verification_code',
    'confirmation_code',
    'activation_code',
    'reset_code',
    'recovery_code',
    'backup_code',
    'invite_code',
    'login_code',
    'magic_code',
    'sms_code',
    'mfa_code',
    '2fa_code',
    'twoFactorCode',
    'security_code',
    'access_code',
    'onetime_code',
    // privacy-conservative additions
    'app_key',
    'appKey',
    'user_key',
    'application_key',
    'session_key',
    'consumer_key',
    'device_key',
    'email_code',
    'email_verification_code',
    'x-key',
    'x_code',
    'sig',
    'Sig',
    // the name inside the last bracket group
    'params[code]',
    'user[key]',
    'a[b][access_key]',
    // every segment counts, not only the last group
    'x[code][]',
    'code[0][]',
    'a[code][0]',
    'a[b][key][c][d]',
    'a [ code ] [0]',
    // Firebase / Azure / OAuth credentials, and a dot-qualified name
    'oobCode',
    'oob_code',
    'client_code',
    'sas_key',
    'sasKey',
    'a.code',
    'session.key',
    'a.b.code',
    // already substring-caught (kept as a regression check on the union)
    'auth_code',
    'authorization_code',
    'secret_key',
    'api_key',
    'x-api-key',
    'private_key',
    'otp_code',
    'code_verifier',
  ])('flags %s', (name) => {
    expect(isSensitiveUrlKey(name)).toBe(true);
  });

  it.each([
    'keyword',
    'keywords',
    'items[0][]',
    'a[sortKey][0]',
    'filter[statusCode][]',
    '[][]',
    'x[',
    'sortKey',
    'sort_key',
    'cacheKey',
    'idempotencyKey',
    'idempotency-key',
    'public_key',
    'publicKey',
    'site_key',
    'primaryKey',
    'a.keyword',
    'items.sortKey',
    'partition_key',
    'foreign_key',
    'keyId',
    'key_name',
    'statusCode',
    'status_code',
    'countryCode',
    'country_code',
    'langCode',
    'zipcode',
    'barcode',
    'encoding',
    'promo_code',
    'coupon_code',
    'referral_code',
    'discount_code',
    'error_code',
    'tracking_code',
    'service_code', // `service` is a key word, not a code word: an airline/product service code is not a credential
    'userx',
    'signal',
    'design',
    'phone_code',
    'sortKey[]',
    'params[keyword]',
    'a[b][statusCode]',
    'x',
    '',
  ])('does not flag %s', (name) => {
    expect(isSensitiveUrlKey(name)).toBe(false);
  });

  it('does not run the compound rule past 48 characters (bounded work on a hostile key)', () => {
    expect(isSensitiveUrlKey(`${'access'.repeat(8)}key`)).toBe(false); // 51 chars
    expect(isSensitiveUrlKey(`${'access'.repeat(6)}key`)).toBe(true); // 39 chars
    expect(isSensitiveUrlKey(`${'sign'.repeat(2000)}x`)).toBe(false);
  });

  it('applies the compound rule up to exactly 48 normalised characters', () => {
    const at48 = `${'access'.repeat(7)}appkey`; // 42 + 3 + 3
    const at49 = `${'access'.repeat(7)}userkey`; // 42 + 4 + 3
    expect([at48.length, at49.length]).toEqual([48, 49]);
    expect(isSensitiveUrlKey(at48)).toBe(true);
    expect(isSensitiveUrlKey(at49)).toBe(false);
  });

  it('is a superset of isSensitiveKey but isSensitiveKey itself leaves code/key alone', () => {
    // JSON bodies, span attributes and local variables keep `{"code":404}` / `for (const key …)`
    expect(isSensitiveKey('code')).toBe(false);
    expect(isSensitiveKey('key')).toBe(false);
    expect(isSensitiveKey('access_key')).toBe(false);
    expect(isSensitiveUrlKey('password')).toBe(true);
  });
});

describe('plainKey', () => {
  it.each([
    ['code', 'code'],
    ['+code+', 'code'],
    ['  "key"  ', 'key'],
    ['code[]', 'code'],
    ['code[0]', 'code'],
    ['code[x[y]', 'code'],
    ['a]b', 'a]b'],
    ['[]', ''],
    ['params[code]', 'params'],
  ])('%j -> %j', (raw, expected) => {
    expect(plainKey(raw)).toBe(expected);
  });
});

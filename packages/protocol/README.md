# @bugsee/protocol

The wire contract of the Bugsee JavaScript SDK: the shapes the SDK uploads and the rules for sanitizing them.

Part of the Bugsee JavaScript SDK (public beta, 0.1.0-beta.x).

This is an internal building block of the Bugsee SDK, not intended to be installed directly. Install `@bugsee/bugsee` instead.

## What it contains

- Wire-shape types for environments, events, traces and reports, and the bundle constants.
- Launch-option key translation and enum maps.
- Sanitizer deny-lists and shape redaction.
- The `./upload-contract.schema.json` JSON schema of the upload bundle.

It is used by `@bugsee/core`, `@bugsee/capture`, `@bugsee/browser`, `@bugsee/node`, `@bugsee/performance`, `@bugsee/electron` and other SDK packages. Its API is internal and may change between releases.

## Sanitizing a page address

`sanitizeUrl` redacts network URLs: userinfo (including `blob:`/`filesystem:`), the values of sensitive keys in the path (`;key=value` matrix), query and fragment (cut at a `#` that starts a `key=`; within a fragment, a secret with a literal `#` is still redacted whole; the first `#` of a URL always ends its query), and a URL nested in a query or fragment value (two levels, raw or percent-encoded). The key test is `isSensitiveUrlKey`: the substring list plus the EXACT names `code`, `key`, `x-key`, `x-code`, `sig` plus a closed list of credential compounds (`access_key`, `app_key`, `user_key`, `session_key`, `signing_key`, `Ocp-Apim-Subscription-Key`, `device_code`, `email_verification_code`, ...) and the name inside any bracket group (`params[code]`, `x[code][]`, `code[0][]`); `keyword`, `sortKey`, `statusCode`, `countryCode`, `cacheKey`, `idempotencyKey` and `public_key` are kept. The same test redacts declared form-urlencoded bodies, multipart field names and flat params; JSON and XML bodies, other text bodies, bare `code=ECONNRESET` tokens in error messages, span-attribute keys and local-variable names use `isSensitiveKey`, which leaves `code` and `key` alone. `data:` URLs are reduced to `data:%3Credacted%3E`, `sanitizeHeaders` runs the URL sanitizer on `Location`, `Referer`, `Content-Location`, `Link` and `Refresh` values, and the nested scan reads at most 16384 characters of nested values per level (a longer address value is replaced with `%3Credacted%3E`, a longer plain value is kept) and fails closed on an address value below the second level (replaced with `%3Credacted%3E`). The scan inside a nested address and the rest below (`sanitizeLocationUrl`) is the page-address layer. `sanitizeLocationUrl(url, options?)` is for the page's own address (the `url` trace, navigation breadcrumbs, navigation transaction names). It adds scheme handling (`data:`/`javascript:`/`vbscript:` reduced to `<scheme>:%3Credacted%3E`, `blob:`/`filesystem:` to their inner origin, `file:` to `file:///.../<last segment>`, `view-source:` sanitizes what it wraps) and uses the same bounded nested scan, then defers to `sanitizeUrl`. The location denylist adds the exact keys `state`, `session`, `sid`, `ticket` (the shared list already catches `sessionid`, `signature`, `otp`, `code_verifier`), the hash-router query is scanned, an address over 8192 characters is clipped and marked `%3Ctruncated%3E`, and a raw `https:/u:p@a.com` or backslash form is read the way a browser would. `sanitizeLocationName(href, pathname)` gives the path-only name used for transaction names. It never throws; a non-string yields the placeholder.

## Links

- Repository: https://github.com/bugsee/bugsee-javascript/tree/main/packages/protocol
- Bugsee: https://bugsee.com

## License

MIT. See the LICENSE file.

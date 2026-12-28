import type { FilterableSpan } from '@bugsee/core';
import {
  isSensitiveKey,
  NAME_SOURCE_ATTRIBUTE,
  REDACTED,
  redactShapes,
  routeQueryStart,
  sanitizeErrorMessage,
  sanitizeHeaders,
  sanitizeOriginFormPath,
  sanitizeUrl,
} from '@bugsee/protocol';
import { ArrayIsArray, ObjectCreate, ObjectEntries } from '@bugsee/util';

// The BUILT-IN span sanitizer, applied to every span unless the integrator installs their own filter
// (the same XOR the network sanitizer follows: a user filter REPLACES the default rather than layering).
//
// It exists because consuming OpenTelemetry now brings in whole categories of data the SDK never had a
// hand in producing: `@opentelemetry/instrumentation-pg` puts executed SQL on `db.statement` with the
// literal values still in it, the GenAI conventions carry prompts and completions verbatim, and HTTP
// instrumentation can carry bodies. Peers default all of that ON in the clear. This SDK's rule is that
// privacy-relevant data is obscured by default, so it is captured — and scrubbed on the way in.

/** Attribute keys whose VALUE is free-form user or model content, whatever it is called upstream. */
const CONTENT_KEYS = new Set([
  'gen_ai.prompt',
  'gen_ai.completion',
  'gen_ai.request.messages',
  'gen_ai.response.messages',
  'gen_ai.content.prompt',
  'gen_ai.content.completion',
  // The current GenAI semantic conventions: structured (array-of-message) content, the main reason
  // complex attributes exist at all.
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'gen_ai.tool.definitions',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
  'http.request.body',
  'http.response.body',
  'graphql.document',
  'graphql.variables',
  'messaging.message.body',
]);

/** Keys carrying a database statement, across the OTel conventions that have named it differently. */
const STATEMENT_KEYS = new Set(['db.statement', 'db.query.text']);

/** Could a `$` right after this character be part of an identifier? A DIGIT does not count (`1$$x$$` opens a quote). */
const isIdentifierTail = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z_$\u0080-￿]/.test(ch);

/** Is this an identifier character, digits included (for the `E` string prefix check)? */
const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;

/** Where a line comment ends: Postgres at CR or LF, MySQL and SQLite at LF only. */
const LF = /\n/g;
const CR_OR_LF = /[\r\n]/g;

/** How a SQL dialect reads the constructs whose extent decides where the string literals are. */
interface Dialect {
  /** `#` starts a line comment (MySQL; in Postgres it is an operator). */
  hashComment: boolean;
  /** The line terminators that end a line comment. */
  lineEnd: RegExp;
  /** Version-conditional and hint comments (`/*!`, `/*M!`, `/*+`) are executed as SQL, so quotes inside them delimit strings (MySQL). */
  executableComments: boolean;
  /** `--` is a comment only when followed by whitespace (MySQL; elsewhere it always is). */
  dashNeedsSpace: boolean;
  /** Block comments nest (Postgres). */
  nestedComments: boolean;
  /** `$tag$ .. $tag$` is a quoted body (Postgres). */
  dollarQuotes: boolean;
  /**
   * Which strings a backslash escapes the next character in: every one (MySQL), only `E'..'` ones (Postgres,
   * standard_conforming_strings on), or none (standard SQL, SQLite..). Postgres with the setting off would be
   * 'every single-quoted one', but wherever that differs from the readings below, MySQL and Postgres-on already
   * disagree at the same point, so it adds nothing and is not scanned.
   */
  backslashEscapes: 'all' | 'e' | 'none';
  /** `[..]` is a quoted identifier (SQL Server); `]]` is its escaped close. */
  brackets: boolean;
  /** `q'<d>..<d>'` is a quoted body (Oracle). */
  qQuotes: boolean;
  /** `'''..'''` and `""".."""` are quoted bodies (BigQuery). */
  tripleQuotes: boolean;
}

/**
 * The dialects a statement could be in. The statement does not say which, and a wrong guess shifts the quote
 * pairing and leaves a later literal in the clear, so the statement is read under EACH of these and anything
 * the readings disagree about fails closed (see `redactSqlLiterals`).
 */
const STANDARD: Dialect = {
  hashComment: false,
  lineEnd: LF,
  executableComments: false,
  dashNeedsSpace: false,
  nestedComments: false,
  dollarQuotes: false,
  backslashEscapes: 'none',
  brackets: false,
  qQuotes: false,
  tripleQuotes: false,
};

const DIALECTS: readonly Dialect[] = [
  // MySQL / MariaDB
  {
    hashComment: true,
    lineEnd: LF,
    executableComments: true,
    dashNeedsSpace: true,
    nestedComments: false,
    dollarQuotes: false,
    backslashEscapes: 'all',
    brackets: false,
    qQuotes: false,
    tripleQuotes: false,
  },
  // Postgres, standard_conforming_strings on
  {
    hashComment: false,
    lineEnd: CR_OR_LF,
    executableComments: false,
    dashNeedsSpace: false,
    nestedComments: true,
    dollarQuotes: true,
    backslashEscapes: 'e',
    brackets: false,
    qQuotes: false,
    tripleQuotes: false,
  },
  // standard SQL and SQLite
  { ...STANDARD },
  // SQL Server: `[..]` identifiers
  { ...STANDARD, brackets: true },
  // Oracle: `q'[..]'` quoting
  { ...STANDARD, qQuotes: true },
  // BigQuery: `'''..'''` bodies (their backslash escapes are read by the triple scan; its other strings, comments
  // and escapes are the MySQL / standard readings above)
  { ...STANDARD, tripleQuotes: true },
];

/** End (exclusive) of the block comment opening at `start`; `-1` when it never closes. */
function blockCommentEnd(sql: string, start: number, nested: boolean): number {
  let depth = 0;
  for (let i = start; i < sql.length - 1; i++) {
    const pair = sql.slice(i, i + 2);
    if (pair === '/*' && (nested || depth === 0)) {
      depth++;
      i++;
    } else if (pair === '*/') {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** End (exclusive) of a quoted run opening at `start`; `-1` when it never closes. */
function runEnd(sql: string, start: number, backslashEscapes: boolean): number {
  const quote = sql[start];
  for (let i = start + 1; i < sql.length; i++) {
    const ch = sql[i];
    if (backslashEscapes && ch === '\\') {
      i++;
    } else if (ch === quote) {
      if (sql[i + 1] !== quote) return i + 1;
      i++; // doubled quote: SQL's own escape
    }
  }
  return -1;
}

/** End (exclusive) of a `'''..'''` / `""".."""` body opening at `start`; `-1` when it never closes. */
function tripleEnd(sql: string, start: number): number {
  const triple = sql.slice(start, start + 3);
  for (let i = start + 3; i < sql.length; i++) {
    if (sql[i] === '\\') i++;
    else if (sql.slice(i, i + triple.length) === triple) return i + 3;
  }
  return -1;
}

const Q_CLOSERS: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' };

/** Is the quote at `at` the opener of an Oracle `q'..'` / `nq'..'` literal (and not the tail of an identifier)? */
function isQQuote(sql: string, at: number): boolean {
  if (!/[qQ]/.test(sql[at - 1] ?? '')) return false;
  const before = /[nN]/.test(sql[at - 2] ?? '') ? at - 3 : at - 2;
  return !isWordChar(sql[before]);
}

/** One reading's output and, per output character, the source offset it came from. */
interface Scan {
  out: string;
  pos: number[];
}

/** One pass over the statement under one dialect: comments dropped, literals replaced by `?`. */
function scan(statement: string, dialect: Dialect): Scan {
  let out = '';
  const pos: number[] = [];
  // `pos` records the SOURCE offset every output character came from (for the space an executable-comment
  // opener or closer prints, the offset just past it; only MySQL reads those, so it never matches), so readings are compared by where in the
  // input a character came from, not just by what it prints (see redactSqlLiterals).
  const put = (text: string, at: number): void => {
    out += text;
    for (let j = 0; j < text.length; j++) pos.push(at + j);
  };
  let i = 0;
  let executableDepth = 0;
  while (i < statement.length) {
    const ch = statement[i] as string;
    const next = statement[i + 1];
    const afterDash = statement[i + 2];
    if (
      (ch === '-' &&
        next === '-' &&
        (!dialect.dashNeedsSpace || afterDash === undefined || afterDash <= ' ')) ||
      (ch === '#' && dialect.hashComment)
    ) {
      dialect.lineEnd.lastIndex = i;
      const eol = dialect.lineEnd.exec(statement)?.index ?? -1;
      put(' ', i);
      if (eol === -1) break;
      i = eol; // keep the terminator itself
    } else if (
      dialect.executableComments &&
      ch === '/' &&
      next === '*' &&
      /^\/\*(?:M?!|\+)/.test(statement.slice(i, i + 4))
    ) {
      // Lex the body as code: skip only the opener (and the version digits) and remember to swallow its `*/`.
      i += statement[i + 2] === 'M' ? 4 : 3;
      while (statement[i] !== undefined && statement[i]! >= '0' && statement[i]! <= '9') i++;
      executableDepth++;
      put(' ', i);
    } else if (ch === '*' && next === '/' && executableDepth > 0) {
      executableDepth--;
      i += 2;
      put(' ', i);
    } else if (ch === '/' && next === '*') {
      put(' ', i);
      const close = blockCommentEnd(statement, i, dialect.nestedComments);
      if (close === -1) break;
      i = close;
    } else if (dialect.brackets && ch === '[') {
      // `]]` is an escaped close. The run is kept as written, so any quote inside it makes the readings disagree.
      let end = i + 1;
      while (end < statement.length && (statement[end] !== ']' || statement[end + 1] === ']')) {
        end += statement[end] === ']' ? 2 : 1;
      }
      if (end >= statement.length) {
        put('?', i);
        break;
      }
      put(statement.slice(i, end + 1), i);
      i = end + 1;
    } else if (
      dialect.qQuotes &&
      ch === "'" &&
      isQQuote(statement, i) &&
      (next ?? ' ') > ' ' &&
      next !== "'"
    ) {
      const close = statement.indexOf(`${Q_CLOSERS[next as string] ?? next}'`, i + 2);
      put('?', i);
      if (close === -1) break;
      i = close + 2;
    } else if (
      dialect.tripleQuotes &&
      (ch === "'" || ch === '"') &&
      statement.slice(i, i + 3) === ch.repeat(3)
    ) {
      const end = tripleEnd(statement, i);
      put('?', i);
      if (end === -1) break;
      i = end;
    } else if (ch === "'" || ch === '"') {
      const escapes =
        dialect.backslashEscapes === 'all' ||
        (ch === "'" &&
          dialect.backslashEscapes === 'e' &&
          /[eE]/.test(statement[i - 1] ?? '') &&
          !isWordChar(statement[i - 2]));
      const end = runEnd(statement, i, escapes);
      put('?', i);
      if (end === -1) break;
      i = end;
    } else if (ch === '`') {
      const end = runEnd(statement, i, false); // backticks never take a backslash escape
      // Only MySQL and SQLite read a backtick as a quote; elsewhere it is a stray character and a quote inside
      // the run is a real delimiter. A quote in the run is therefore ambiguous: fail closed.
      const run = end === -1 ? undefined : statement.slice(i, end);
      if (run === undefined || /['"$#]|--|\/\*/.test(run)) {
        put('?', i);
        break;
      }
      put(run, i);
      i = end;
    } else if (ch === '$' && dialect.dollarQuotes && !isIdentifierTail(statement[i - 1])) {
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(statement)?.[0];
      if (tag === undefined) {
        put(ch, i);
        i++;
        continue;
      }
      const close = statement.indexOf(tag, i + tag.length);
      put('?', i);
      if (close === -1) break;
      i = close + tag.length;
    } else {
      put(ch, i);
      i++;
    }
  }
  return { out, pos };
}

/**
 * Replace the LITERALS in a SQL statement with placeholders, keeping its shape.
 *
 * `SELECT * FROM users WHERE email = 'a@b.com'` becomes `SELECT * FROM users WHERE email = ?`, which is
 * the form that is actually useful in a report: it groups (every execution of one query looks the same)
 * and it carries no customer data.
 *
 * It TOKENISES rather than pairing quotes, because a quote that is not a string delimiter shifts the pairing
 * and leaves the next literal in the clear. Comments are dropped (they can carry data and their apostrophes
 * are not delimiters), `'..'` / `".."` strings honour doubled quotes, backtick identifiers are kept whole and
 * `$tag$..$tag$` bodies are one literal. Which of these constructs a statement uses depends on its dialect
 * (`#` comments, `--` spacing, nested comments, dollar quotes and backslash escapes all differ) and the
 * statement does not say which, so it is scanned under every dialect in `DIALECTS` and the result is cut
 * where the readings first disagree: the agreed prefix is kept, the rest is redacted. Anything that never
 * closes (including a statement cut by a length cap) likewise fails CLOSED to the end. The price is shape:
 * a statement using a dialect-specific construct may lose its tail, which is the safe side of the trade.
 * SQL Server `[..]` identifiers, Oracle `q'..'` bodies and BigQuery `'''..'''` bodies are read too, so a quote
 * inside them cuts rather than shifting the pairing. Numbers are redacted even when a keyword is glued on.
 * Examples that cut: `#` (MySQL comment, Postgres JSON operator `#>`, SQL Server `#tmp`), `$$` bodies,
 * a backslash-escaped quote, and MySQL-style `/*!` / `/*+` comments (so Oracle-style hints cut too).
 */
export function redactSqlLiterals(statement: string): string {
  const [first, ...rest] = DIALECTS.map((dialect) => scan(statement, dialect)) as [Scan, ...Scan[]];
  let out = first.out;
  let outPos = first.pos;
  for (const other of rest) {
    // Compare by SOURCE position as well as by character: a suffix that prints the same but comes from a
    // different part of the input is literal content in one reading and code in another (`'a\'X'X`).
    let k = 0;
    while (
      k < out.length &&
      k < other.out.length &&
      out[k] === other.out[k] &&
      outPos[k] === other.pos[k]
    ) {
      k++;
    }
    if (k === out.length && k === other.out.length) continue;
    out = `${out.slice(0, k)}?`;
    outPos = [...outPos.slice(0, k), -1];
  }
  // numeric literals (decimal, exponent, hex/binary/octal, underscore-separated), but never the digits inside an identifier like `column2`
  // (a keyword may be glued straight on: `123456789AND`)
  return out.replace(
    /\b(?:0x[0-9a-f_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.(?:\d[\d_]*)?)?(?:e[+-]?\d[\d_]*)?)/gi,
    '?',
  );
}

/** Attribute keys whose value is a real request TARGET (path + query): the query is dropped at its first `?`, no router syntax. */
const TARGET_KEYS = new Set(['http.target', 'url.path']);

/** Attribute keys whose value is a span NAME built from a request (it may also be a route pattern): the query is dropped. */
const NAME_KEYS = new Set(['next.span_name']);

/** Attribute keys whose value is a full URL: the SDK's own URL policy (sensitive values redacted, userinfo password removed). */
const URL_KEYS = new Set(['http.url', 'url.full', 'url.original', 'http.request.url']);

/** Attribute keys whose value IS a query string. */
const QUERY_KEYS = new Set(['url.query']);

/**
 * Drop the query of every ADDRESS in a span name or target (`GET /api/boom?token=...`): a whitespace-separated token
 * that STARTS with `/` or `scheme://`, cut at its first `?` (an absolute URL also at its `#`), the rest through `sanitizeUrl` (userinfo, matrix
 * parameters, secret shapes; also for an address with NO query). A framework
 * names its request span from the raw request, and a query routinely carries tokens; the SDK's own `http.server` name carries a route PATTERN (`/:id?/edit`), whose `?` is syntax, which `routeQueryStart` keeps.
 * Returns the SAME string when no address carries a query or fragment.
 */
function stripAddressQuery(text: string, target = false): string {
  return text.replace(/\S+/g, (token) => {
    // An address STARTS the token (`/path`, `scheme://host`): a quoted or embedded one (`'https://x/a?b'` inside a SQL statement,
    // `file=/var/x`) is not a request address and is left whole rather than cut mid-quote.
    const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(token);
    if (!(absolute || token.startsWith('/'))) return token;
    // A fragment never reaches a server, so only an ABSOLUTE URL (which can carry one, `#access_token=`) is cut at it. A `/…` token is
    // a request target OR a router PATTERN (the SDK's own `http.server` names are `METHOD /users/:id?/edit`): its query is found with
    // the route-syntax-aware scan, so an optional parameter (`/:id?`, `/:id(colou?r)`, `{id?}`) is not cut, and a file path such as
    // `/var/data/x#1` keeps its tail.
    // A real request TARGET (`http.target`) never carries router syntax: its first `?` starts the query, whatever precedes it.
    const cut = absolute
      ? token.search(/[?#]/)
      : target
        ? token.search(/\?/)
        : routeQueryStart(token);
    const head = cut === -1 ? token : token.slice(0, cut);
    return sanitizeOriginFormPath(head);
  });
}

/**
 * The spans whose name is a router PATTERN (`GET /users/:id?/edit`, `/:lang?/products`) are the SDK's own server transactions
 * (`operation: 'http.server'`) and any transaction an adapter NAMED from a route or a custom name (`bugsee.name_source` `route` /
 * `custom`: the client `navigation` / `pageload` ones). A consumed span (Next's request span, any OTel instrumentation) is named from the raw request, where the first `?`
 * is always the query: a `?` that merely LOOKS like router syntax there (`/files/*?/<token>`) must not keep it.
 */
const OWN_SERVER_OPERATION = 'http.server';

/**
 * Attribute keys whose value is a URL (or a part of one), whatever shape it has: OpenTelemetry's HTTP conventions, old
 * and new. `url.query` / `url.fragment` carry their part WITHOUT the `?` / `#`, so they are re-delimited for the scan.
 * Any other string that STARTS with `scheme://` is also scanned (`db.connection_string`, a custom `callback_url`): the
 * span carries what the instrumentation saw, and a request URL is not obscured by the library that recorded it.
 */
/** OpenTelemetry's `http.request.header.<name>` / `http.response.header.<name>` attributes. */
const HTTP_HEADER_ATTRIBUTE = /^http\.(?:request|response)\.header\.(.+)$/;
const SCHEME_URL = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** The one place a span string is scrubbed as a URL: the shared network sanitizer (query, fragment, matrix, userinfo,
 *  nested values; `code` / `key` included). Returns the same string when nothing needed changing. */
function scrubUrlText(key: string | undefined, value: string): string {
  // the request-address rules (query of a target / span name dropped; `url.query` is redacted whole by scrubAddress, before this): the same for a flat value, a nested
  // one and an array ITEM, so a keyed array cannot slip past them
  if (key !== undefined) {
    if (TARGET_KEYS.has(key) || NAME_KEYS.has(key)) return stripAddressQuery(value, true);
  }
  if (key === 'url.fragment') return sanitizeUrl(`#${value}`).slice(1);
  const header = HTTP_HEADER_ATTRIBUTE.exec(key ?? '');
  // `http.response.header.location: ['/cb?code=S']`: the header rules (URL headers, Link, Refresh) decide, not a copy of them
  if (header !== null)
    return sanitizeHeaders({ [header[1] as string]: value })[header[1] as string] ?? value;
  return (key !== undefined && URL_KEYS.has(key)) || SCHEME_URL.test(value)
    ? sanitizeUrl(value)
    : value;
}

/**
 * Scrub one span's attributes. Returns the SAME span when nothing needed changing, so the common case —
 * an SDK-produced span with no such attributes — copies nothing.
 *
 * Assumes BOUNDED input: nested values are walked with only a depth limit, so a raw cyclic or branching
 * object would not finish. The performance extension runs `normalizeTransactionAttributes` on every
 * transaction first; a direct caller must do the same.
 */
export function sanitizeSpan(span: FilterableSpan): FilterableSpan {
  const nameSource = span.attributes?.[NAME_SOURCE_ATTRIBUTE];
  // false: a route pattern, scanned with router syntax in mind
  const target =
    span.operation !== OWN_SERVER_OPERATION && nameSource !== 'route' && nameSource !== 'custom';
  // The description (a child span's, or the transaction root's NAME) is free text that instrumentations fill with whatever they saw
  // (`GET https://api/x?code=…`): the address query is dropped, then every URL / `key=value` left in it goes through the shared URL rule.
  const description =
    typeof span.description === 'string'
      ? sanitizeErrorMessage(stripAddressQuery(span.description, target))
      : span.description;
  // A recorded-external span may lack a string operation: that is not this sanitizer's to throw on.
  const operation =
    typeof span.operation === 'string' ? stripAddressQuery(span.operation, target) : span.operation;
  const named: FilterableSpan =
    description === span.description && operation === span.operation
      ? span
      : { ...span, ...(description !== undefined ? { description } : {}), operation };
  const attributes = span.attributes;
  if (attributes === undefined) {
    return named;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of ObjectEntries(attributes)) {
    const scrubbed = sanitizeAttribute(key, value);
    if (scrubbed !== value) {
      changed = true;
    }
    out[key] = scrubbed;
  }
  return changed ? { ...named, attributes: out } : named;
}

/** How deep the nested walk goes; below it the subtree is redacted whole rather than recursed into. */
const MAX_WALK_DEPTH = 16;

/** Does this value need the nested walk (a map, or an array holding something other than scalars)? */
const isComplex = (value: unknown): boolean =>
  value !== null &&
  typeof value === 'object' &&
  !(ArrayIsArray(value) && value.every((item) => item === null || typeof item !== 'object'));

/**
 * The same rules as the flat path, applied to a NESTED (OpenTelemetry API 1.10 `AnyValue`) attribute: a
 * sensitive key redacts its whole value at any depth, content keys redact, statement keys keep their shape,
 * and string leaves are scanned for secret shapes. Returns the SAME value when nothing changed.
 *
 * Why this exists: `user: { password }` and `http.request.headers: { authorization }` carry exactly the data
 * the flat keys `user.password` / `http.request.headers.authorization` are redacted for, and a rule that only
 * looked at the top-level key would let them through verbatim.
 */
function sanitizeNested(value: unknown, depth: number, statement = false, key?: string): unknown {
  if (typeof value === 'string') {
    // Under a statement key every string leaf is SQL: keep its shape, lose its literals.
    return redactShapes(statement ? redactSqlLiterals(value) : scrubUrlText(key, value));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_WALK_DEPTH) {
    return REDACTED;
  }
  if (ArrayIsArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = sanitizeNested(item, depth + 1, statement, key);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? items : value;
  }
  let changed = false;
  const out: Record<string, unknown> = ObjectCreate(null);
  for (const [key, member] of ObjectEntries(value)) {
    const next = sanitizeMember(key, member, depth, statement);
    if (next !== member) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

/**
 * The request-address rules for ONE attribute key, flat or nested (the same dispatch for both): the query of a target or a name built
 * from one is dropped, a full URL follows the SDK's URL policy, and `url.query` is the query itself. Returns `value` itself when the
 * key is not an address key or its value is not a string (a non-string value is left to the generic rules).
 */
function scrubAddress(key: string, value: unknown): unknown {
  if (QUERY_KEYS.has(key)) return REDACTED;
  if (typeof value !== 'string') return value;
  if (TARGET_KEYS.has(key) || NAME_KEYS.has(key)) return stripAddressQuery(value, true);
  if (URL_KEYS.has(key)) return sanitizeUrl(value);
  return value;
}

function sanitizeMember(key: string, value: unknown, depth: number, statement: boolean): unknown {
  if (STATEMENT_KEYS.has(key)) {
    return typeof value === 'string'
      ? redactSqlLiterals(value)
      : sanitizeNested(value, depth + 1, true);
  }
  if (CONTENT_KEYS.has(key) || isSensitiveKey(key)) {
    return REDACTED;
  }
  const address = scrubAddress(key, value);
  if (address !== value) {
    // An inherited statement key: every string leaf under it is SQL, an address leaf included.
    return statement && typeof address === 'string' ? redactSqlLiterals(address) : address;
  }
  return sanitizeNested(value, depth + 1, statement, key);
}

function sanitizeAttribute(key: string, value: unknown): unknown {
  // A statement keeps its SHAPE — that is what makes it worth reporting at all — while losing its data.
  if (STATEMENT_KEYS.has(key)) {
    if (typeof value === 'string') return redactSqlLiterals(value);
    // A statement carried as a map or an array: every string leaf under it is SQL.
    return isComplex(value) || ArrayIsArray(value) ? sanitizeNested(value, 0, true) : value;
  }
  // Free-form content: there is no shape worth keeping, and a prompt is as sensitive as a password.
  if (CONTENT_KEYS.has(key)) {
    return REDACTED;
  }
  // …and the general rule, through the SDK's single definition of a sensitive key rather than a list
  // restated here. `db.user` stays; `db.password` does not.
  //
  // The FULL key is enough, and deliberately so. An earlier version also tested the leaf (`password`
  // out of `db.password`) — dead code, because `isSensitiveKey` is a substring match and the leaf is a
  // substring of the key, so it can never match when the key does not. It also called
  // `isSensitiveInput({ name: leaf })`, which is a DOM-ELEMENT predicate reading `type` and `matches`:
  // handed a plain object it returns false for every input, always. A mutation run found both.
  if (isSensitiveKey(key)) {
    return REDACTED;
  }
  // A request address: the query of a target or a name built from one is dropped, a full URL follows the SDK's URL policy, and
  // `url.query` is the query itself. A non-string value of these keys is left to the generic rules below.
  const address = scrubAddress(key, value);
  if (address !== value) return address;
  if (typeof value === 'string') {
    return scrubUrlText(key, value);
  }
  // A flat array of strings (`http.request.header.referer: ['https://app/cb?code=S']`): each one, by the same rule.
  if (ArrayIsArray(value) && value.some((item) => typeof item === 'string')) {
    let arrayChanged = false;
    const items = value.map((item) => {
      if (typeof item !== 'string') return item;
      const next = scrubUrlText(key, item);
      if (next !== item) arrayChanged = true;
      return next;
    });
    if (!isComplex(value)) return arrayChanged ? items : value;
  }
  // A nested value gets the same rules on ITS keys (see sanitizeNested).
  return isComplex(value) ? sanitizeNested(value, 0, false, key) : value;
}

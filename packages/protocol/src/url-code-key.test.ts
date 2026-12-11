import { describe, expect, it } from 'vitest';
import {
  REDACTED,
  sanitizeBody,
  sanitizeErrorMessage,
  sanitizeHeaders,
  sanitizeLocationUrl,
  sanitizeParams,
  sanitizeUrl,
} from './index';
import { expectLinearIn, LINEARITY_TEST_TIMEOUT_MS } from './linear-time.test-helper';
import { redactFormBody } from './pairs';
import { MAX_NESTED_INPUT_CHARS } from './url';

// `code` and `key` (and the closed compound list, see `isSensitiveUrlKey`) in every place a URL carries a
// parameter: query, #fragment, matrix, percent-encoded name, repeated, mixed case, nested in another value.
// Run against BOTH engines (network `sanitizeUrl`, page `sanitizeLocationUrl`): each must hide the secret.

const R = '%3Credacted%3E';
const engines: [string, (url: string) => string][] = [
  ['sanitizeUrl', (u) => sanitizeUrl(u)],
  ['sanitizeLocationUrl', (u) => sanitizeLocationUrl(u)],
];

describe.each(engines)('%s: code / key', (_name, run) => {
  it.each([
    ['query code', 'https://a.com/cb?code=SECRET1&x=1', `https://a.com/cb?code=${R}&x=1`],
    ['query key', 'https://a.com/m?key=AIzaSECRET1&x=1', `https://a.com/m?key=${R}&x=1`],
    ['mixed case', 'https://a.com/?Key=SECRET1&CODE=SECRET2', `https://a.com/?Key=${R}&CODE=${R}`],
    [
      'repeated',
      'https://a.com/?key=SECRET1&k=2&key=SECRET2',
      `https://a.com/?key=${R}&k=2&key=${R}`,
    ],
    [
      'percent-encoded names',
      'https://a.com/?%6Bey=SECRET1&c%6Fde=SECRET2&%4BEY=SECRET3',
      `https://a.com/?%6Bey=${R}&c%6Fde=${R}&%4BEY=${R}`,
    ],
    [
      'array name',
      'https://a.com/?code[]=SECRET1&code%5B%5D=SECRET2',
      `https://a.com/?code[]=${R}&code%5B%5D=${R}`,
    ],
    ['fragment code', 'https://a.com/cb#code=SECRET1&x=1', `https://a.com/cb#code=${R}&x=1`],
    ['fragment key', 'https://a.com/cb#key=SECRET1', `https://a.com/cb#key=${R}`],
    [
      'fragment access_token + code (hybrid flow)',
      'https://a.com/cb#access_token=SECRET1&code=SECRET2',
      `https://a.com/cb#access_token=${R}&code=${R}`,
    ],
    ['matrix key', 'https://a.com/p;key=SECRET1;x=1/q', `https://a.com/p;key=${R};x=1/q`],
    ['matrix code', 'https://a.com/p;code=SECRET1/q', `https://a.com/p;code=${R}/q`],
    [
      'compound names',
      'https://a.com/?access_key=S1&Ocp-Apim-Subscription-Key=S2&device_code=S3&aws_access_key_id=S4',
      `https://a.com/?access_key=${R}&Ocp-Apim-Subscription-Key=${R}&device_code=${R}&aws_access_key_id=${R}`,
    ],
    [
      'near-misses are kept',
      'https://a.com/?keyword=k&sortKey=s&statusCode=200&countryCode=US&zipcode=9&cacheKey=c&idempotencyKey=i&promo_code=P',
      'https://a.com/?keyword=k&sortKey=s&statusCode=200&countryCode=US&zipcode=9&cacheKey=c&idempotencyKey=i&promo_code=P',
    ],
  ])('%s', (_label, input, expected) => {
    expect(run(input)).toBe(expected);
  });

  it.each([
    ['raw nested URL', 'https://a.com/?redirect=https://b.com/cb?code=SECRET1&ok=1'],
    [
      'encoded nested URL',
      'https://a.com/?redirect=https%3A%2F%2Fb.com%2Fcb%3Fcode%3DSECRET1%26ok%3D1',
    ],
    ['encoded nested key', 'https://a.com/?next=https%3A%2F%2Fb.com%2Fm%3Fkey%3DSECRET1'],
    ['encoded nested path + code', 'https://a.com/?returnTo=%2Fcb%3Fcode%3DSECRET1'],
    ['encoded nested fragment', 'https://a.com/?next=https%3A%2F%2Fb.com%2F%23code%3DSECRET1'],
    [
      'double-encoded nested URL',
      'https://a.com/?next=https%253A%252F%252Fb.com%252Fcb%253Fcode%253DSECRET1',
    ],
    ['fragment-nested', 'https://a.com/#next=https%3A%2F%2Fb.com%2Fcb%3Fkey%3DSECRET1'],
  ])('nested in another value: %s', (_label, input) => {
    const out = run(input);
    expect(out).not.toContain('SECRET1');
    expect(out).toContain('redacted');
  });
});

describe('form bodies', () => {
  it('redacts code and key in a urlencoded body (OAuth token exchange)', () => {
    expect(redactFormBody('grant_type=authorization_code&code=SECRET1&key=SECRET2&keyword=k')).toBe(
      `grant_type=authorization_code&code=${R}&key=${R}&keyword=k`,
    );
  });
});

describe('error messages quoting a URL', () => {
  it('redacts code and key', () => {
    expect(sanitizeErrorMessage('failed https://a.com/cb?code=SECRET1&key=SECRET2 (404)')).toBe(
      `failed https://a.com/cb?code=${R}&key=${R} (404)`,
    );
  });
});

describe.each(engines)('%s: hash-router fragment with a real query, data:, sig', (_name, run) => {
  it.each([
    [
      'route query after a real query',
      'https://a/cb?x=1#/route?code=SECRET1',
      `https://a/cb?x=1#/route?code=${R}`,
    ],
    [
      'lang then route',
      'https://app/?lang=en#/callback?code=SECRET1',
      `https://app/?lang=en#/callback?code=${R}`,
    ],
    ['route query, key', 'https://a/#/m?key=SECRET1&n=2', `https://a/#/m?key=${R}&n=2`],
    [
      'second # piece',
      'https://a/#/cb?x=1#access_token=SECRET1',
      `https://a/#/cb?x=1#access_token=${R}`,
    ],
    [
      'azure sas sig',
      'https://acct.blob.core.windows.net/c/b?sv=1&sig=SECRET1&se=2',
      `https://acct.blob.core.windows.net/c/b?sv=1&sig=${R}&se=2`,
    ],
    ['signal is not sig', 'https://a/?signal=1&design=2', 'https://a/?signal=1&design=2'],
  ])('%s', (_label, input, expected) => {
    expect(run(input)).toBe(expected);
  });

  it('a data: URL keeps nothing of its payload', () => {
    expect(run('data:text/plain;key=SECRET1,hello?code=1')).toBe(`data:${R}`);
  });
});

describe('sanitizeUrl: data: scheme', () => {
  it('also when it has leading whitespace and a different case', () => {
    expect(sanitizeUrl('  DATA:text/plain;code=SECRET1,x')).toBe(`data:${R}`);
  });
});

describe('bare error-message tokens use the plain denylist, forms use the URL rule', () => {
  it('keeps code= and key= diagnostics in a message but redacts a password', () => {
    expect(sanitizeErrorMessage('request failed code=ECONNRESET')).toBe(
      'request failed code=ECONNRESET',
    );
    expect(sanitizeErrorMessage('grpc error code=14 key=users/42')).toBe(
      'grpc error code=14 key=users/42',
    );
    expect(sanitizeErrorMessage('login password=hunter2')).toBe(`login password=${R}`);
  });

  it('keeps code/key in a text/plain or JSON-ish-but-unparsable body, redacts them in a declared form body', () => {
    expect(sanitizeBody('code=404&key=users', 'text/plain')).toBe('code=404&key=users');
    expect(sanitizeBody('code=404&key=users', undefined)).toBe('code=404&key=users');
    expect(
      sanitizeBody(
        'grant_type=authorization_code&code=SECRET1&key=SECRET2',
        'application/x-www-form-urlencoded; charset=UTF-8',
      ),
    ).toBe(`grant_type=authorization_code&code=${R}&key=${R}`);
  });

  it('an unparsable JSON body keeps code/key (plain rule) unless it is declared a form', () => {
    const body = '{"n": NaN, code=404&key=users';
    expect(sanitizeBody(body, 'application/json')).toBe(body);
    expect(sanitizeBody(body, 'application/x-www-form-urlencoded')).toContain(R);
  });

  it('multipart form fields use the URL rule; XML element and attribute names keep code/key (S3 <Key>, <Code>)', () => {
    const body = [
      '--B',
      'Content-Disposition: form-data; name="verification_code"',
      '',
      'SECRET1',
      '--B',
      'Content-Disposition: form-data; name="code"',
      '',
      'SECRET2',
      '--B',
      'Content-Disposition: form-data; name="keyword"',
      '',
      'kept',
      '--B--',
      '',
    ].join('\r\n');
    const out = sanitizeBody(body, 'multipart/form-data; boundary=B');
    expect(out).not.toMatch(/SECRET/);
    expect(out).toContain('kept');
    const xml = '<Error><Code>NoSuchKey</Code><Key>a/b</Key></Error>';
    expect(sanitizeBody(xml, 'application/xml')).toBe(xml);
  });

  it('sanitizeParams redacts code and key', () => {
    expect(sanitizeParams({ code: 'S', key: 'S', keyword: 'k' })).toEqual({
      code: '<redacted>',
      key: '<redacted>',
      keyword: 'k',
    });
  });
});

describe('headers that carry a URL', () => {
  it('redacts code/key in Location, Referer, Content-Location, Link targets and the Refresh url', () => {
    const out = sanitizeHeaders({
      Location: 'https://a/cb?code=SECRET1&x=1',
      referer: 'https://app/p?key=SECRET2#code=SECRET3',
      'Content-Location': '/x;key=SECRET4',
      Link: '<https://a/p?code=SECRET5>; rel="next", </ok?page=2>; rel=prev',
      Refresh: '5; url=https://a/p?key=SECRET6',
      'X-Other': 'https://a/p?code=kept-as-is',
    });
    expect(out.Location).toBe(`https://a/cb?code=${R}&x=1`);
    expect(out.referer).toBe(`https://app/p?key=${R}#code=${R}`);
    expect(out['Content-Location']).toBe(`/x;key=${R}`);
    expect(out.Link).toBe(`<https://a/p?code=${R}>; rel="next", </ok?page=2>; rel=prev`);
    expect(out.Refresh).toBe(`5; url=https://a/p?key=${R}`);
    expect(out['X-Other']).toBe('https://a/p?code=kept-as-is');
  });

  it('leaves a Refresh without a url and a plain Link alone', () => {
    const out = sanitizeHeaders({ Refresh: '5', link: 'nothing' });
    expect(out).toEqual({ Refresh: '5', link: 'nothing' });
  });
});

describe('the network nested scan is bounded', () => {
  it('a long unrelated parameter does not switch the nested scan off for the others', () => {
    const pad = 'x'.repeat(20_000);
    const next = encodeURIComponent('https://d.io/cb?code=SECRET1&x=1');
    for (const url of [
      `https://a.io/p?pad=${pad}&next=${next}`,
      `https://a.io/p?next=${next}&pad=${pad}`,
    ]) {
      const out = sanitizeUrl(url);
      expect(out).not.toContain('SECRET1');
      expect(out).toContain(pad); // the unrelated value is kept
    }
  });

  it('a nested value too long to scan fails closed when it looks like an address, and is kept when it does not', () => {
    const long = `https://d.io/cb?code=SECRET1&p=${'y'.repeat(MAX_NESTED_INPUT_CHARS)}`;
    const out = sanitizeUrl(`https://a.io/p?next=${encodeURIComponent(long)}&k=1`);
    expect(out).not.toContain('SECRET1');
    expect(out).toBe(`https://a.io/p?next=${R}&k=1`);
    const plain = sanitizeUrl(`https://a.io/p?note=${'z'.repeat(MAX_NESTED_INPUT_CHARS + 5)}`);
    expect(plain).toContain('z'.repeat(MAX_NESTED_INPUT_CHARS + 5));
  });

  it('the scan budget is shared by the values of one level: later address values fail closed once it is spent', () => {
    const v = encodeURIComponent(`https://d.io/cb?a=${'q'.repeat(9000)}`);
    const out = sanitizeUrl(
      `https://a.io/p?n1=${v}&n2=${v}&n3=${encodeURIComponent('https://d.io/cb?code=SECRET1')}`,
    );
    expect(out).not.toContain('SECRET1');
  });

  it('an over-budget ENCODED address with no ? # or ; (userinfo only) fails closed too', () => {
    const big = `${'a'.repeat(MAX_NESTED_INPUT_CHARS)}`;
    const out = sanitizeUrl(`https://a.io/p?x=${encodeURIComponent(`https://u:pw@h/${big}`)}`);
    expect(out).not.toContain('pw');
    expect(out).toBe(`https://a.io/p?x=${R}`);
  });

  it('plain values never spend the budget (a harmless address after many long plain values is still scanned)', () => {
    const pads = Array.from({ length: 6 }, (_, i) => `p${i}=${'x'.repeat(9000)}`).join('&');
    const out = sanitizeUrl(
      `https://a.io/p?${pads}&next=${encodeURIComponent('/cb?x=1&code=SECRET1')}`,
    );
    expect(out).not.toContain('SECRET1');
    expect(out).toContain(`next=${encodeURIComponent(`/cb?x=1&code=${R}`)}`);
  });

  it('a dot-relative nested path is an address', () => {
    expect(sanitizeUrl('https://a/?next=.%2Fcb%3Bcode%3DSECRET1')).not.toContain('SECRET1');
    expect(sanitizeUrl('https://a/?next=..%2Fcb%3Fcode%3DSECRET1')).not.toContain('SECRET1');
  });

  it('an address three levels down is not left in the clear (encoded and raw)', () => {
    const l1 = 'https://d.io/cb?code=SECRET1';
    const l2 = `https://h1.io/p?next=${encodeURIComponent(l1)}`;
    const l3 = `https://h2.io/p?next=${encodeURIComponent(l2)}`;
    const deep = `https://h3.io/p?next=${encodeURIComponent(l3)}`;
    expect(sanitizeUrl(deep)).not.toContain('SECRET1');
    expect(
      sanitizeUrl(
        `https://h3.io/p?next=https://h2.io/p?next=https://h1.io/p?next=https://d.io/cb?code=SECRET1`,
      ),
    ).not.toContain('SECRET1');
    // two levels keep working as before
    expect(sanitizeUrl(l2)).toBe(
      `https://h1.io/p?next=${encodeURIComponent('https://d.io/cb?code=%3Credacted%3E')}`,
    );
  });

  it(
    'is linear in the URL length for nested values (ratio, not wall clock)',
    () => {
      const build = (n: number): string =>
        `https://h/p?${'next=https%3A%2F%2Fb%2F%3Fa%3D1&'.repeat(Math.floor(n / 34))}`.slice(
          0,
          MAX_NESTED_INPUT_CHARS,
        );
      // the cap makes the nested pass constant for large inputs; the whole call stays linear
      const bigUrl = (n: number): string =>
        `https://h/p?${'next=https%3A%2F%2Fb%2F%3Fa%3D1&'.repeat(Math.floor(n / 34))}`;
      expect(sanitizeUrl(build(8000))).toBeTypeOf('string');
      expectLinearIn(bigUrl, (u) => void sanitizeUrl(u), 400_000);
      expectLinearIn(
        (n) => `https://h/p?${'next=https%3A%2F%2Fb%2F%3Fa%3D1&'.repeat(Math.floor(n / 34))}`,
        (u) => void sanitizeUrl(u),
        MAX_NESTED_INPUT_CHARS,
      );
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

describe('review round 6', () => {
  it.each([
    ['%2526', 'https://a/?next=https%3A%2F%2Fb%2F%3Fcode%3DHEAD%2526TAIL'],
    ['%2523', 'https://a/?next=https%3A%2F%2Fb%2F%3Fcode%3DHEAD%2523TAIL'],
  ])('an escaped delimiter inside a nested value stays part of it (%s)', (_label, url) => {
    const out = sanitizeUrl(url);
    expect(out).not.toContain('HEAD');
    expect(out).not.toContain('TAIL');
  });

  it('a nested data: URL is dropped like a top-level one', () => {
    expect(sanitizeUrl('https://a/?next=data%3Atext%2Fplain%2CPRIVATE')).not.toContain('PRIVATE');
  });

  it('a nested value that merely starts with data: is kept; a real nested data URL is dropped', () => {
    expect(sanitizeUrl('https://x/search?q=data:science')).toBe('https://x/search?q=data:science');
    expect(sanitizeUrl('https://a/?next=data%3Atext%2Fplain%3Bbase64%2CPRIVATE')).not.toContain(
      'PRIVATE',
    );
  });

  it('a form token with a # keeps being read as a form field', () => {
    expect(sanitizeErrorMessage('failed password=p#ss now')).toBe(`failed password=${R} now`);
    expect(sanitizeErrorMessage('saw #code=S1 and /cb#key=S2')).toBe(
      `saw #code=${R} and /cb#key=${R}`,
    );
  });

  it('a matrix-form path in free text is scrubbed; a bare code= diagnostic is not', () => {
    expect(sanitizeErrorMessage('at /cb;code=S1;key=S2/x')).toBe(`at /cb;code=${R};key=${R}/x`);
    expect(sanitizeErrorMessage('grpc code=14 failed')).toBe('grpc code=14 failed');
  });

  it.each([
    ['%20', 'https://a/?next=%20https%3A%2F%2Fb%2F%3Fcode%3DHEAD%2526TAIL'],
    ['+', 'https://a/?next=+https%3A%2F%2Fb%2F%3Fcode%3DHEAD%2526TAIL'],
    ['%20 and %2523', 'https://a/?next=%20https%3A%2F%2Fb%2F%3Fcode%3DHEAD%2523TAIL'],
  ])('leading blanks do not defeat the once-decoded reading (%s)', (_label, url) => {
    const out = sanitizeUrl(url);
    expect(out).not.toContain('HEAD');
    expect(out).not.toContain('TAIL');
  });

  it.each([
    ['a=1,password=S1', `a=1,password=${R}`],
    ['a=1\npassword=S1&x=1', `a=1\npassword=${R}&x=1`],
    ['a=1\r\ntoken=S1', `a=1\r\ntoken=${R}`],
    ['a=1,code=x\nSECRET1&x=1', `a=1,code=${R}&x=1`],
    ['password=pa,ss&x=1', `password=${R}&x=1`],
    ['token=a\nb&x=1', `token=${R}&x=1`],
  ])('a declared form keeps the legacy , and newline separators for pair discovery (%j)', (body, expected) => {
    expect(sanitizeBody(body, 'application/x-www-form-urlencoded')).toBe(expected);
  });

  it('header NAMES in the credential list are redacted like their query-string spelling', () => {
    const out = sanitizeHeaders({
      'Ocp-Apim-Subscription-Key': 'S1',
      'X-Key': 'S2',
      'X-Code': 'S3',
      'X-Access-Key': 'S4',
      'X-Request-Id': 'keep',
      'Upgrade-Insecure-Requests': '1',
      'WWW-Authenticate': 'Bearer error="invalid_token"',
    });
    expect(out).toEqual({
      'Ocp-Apim-Subscription-Key': REDACTED,
      'X-Key': REDACTED,
      'X-Code': REDACTED,
      'X-Access-Key': REDACTED,
      'X-Request-Id': 'keep',
      'Upgrade-Insecure-Requests': '1',
      'WWW-Authenticate': 'Bearer error="invalid_token"',
    });
  });

  it('a declared form finds a legacy ; pair whose first segment is not form-shaped', () => {
    expect(sanitizeBody('flag;password=hunter2&x=1', 'application/x-www-form-urlencoded')).toBe(
      `flag;password=${R}&x=1`,
    );
  });

  it('a matrix path preceded by punctuation or a name is scrubbed in free text', () => {
    expect(sanitizeErrorMessage('saw (/cb;code=S1;key=S2/x)')).toBe(
      `saw (/cb;code=${R};key=${R}/x)`,
    );
    expect(sanitizeErrorMessage('x=/cb;code=S1')).toBe(`x=/cb;code=${R}`);
    expect(sanitizeErrorMessage('exit code=14;retry=1/2')).toBe('exit code=14;retry=1/2');
  });

  it.each([
    ['code=prefix;SECRET1&x=1', `code=${R}&x=1`],
    ['password=hello;world&x=1', `password=${R}&x=1`],
    ['code=a,SECRET1&x=1', `code=${R}&x=1`],
  ])('a declared form value keeps its ; and , (%s)', (body, expected) => {
    expect(sanitizeBody(body, 'application/x-www-form-urlencoded')).toBe(expected);
  });

  it('a declared form body splits only on &: a comma, newline or ; is part of the value', () => {
    const form = 'application/x-www-form-urlencoded';
    expect(sanitizeBody('code=prefix,SECRET1&x=1', form)).toBe(`code=${R}&x=1`);
    expect(sanitizeBody('code=a\nSECRET1&x=1', form)).toBe(`code=${R}&x=1`);
    // prose keeps its separators
    expect(sanitizeBody('code=404,key=users', 'text/plain')).toBe('code=404,key=users');
  });
});

describe('fragment-only addresses in free text (round 5)', () => {
  it.each([
    ['GET /cb#code=S1&n=2', `GET /cb#code=${R}&n=2`],
    ['at (/cb#code=S1)', `at (/cb#code=${R}`],
    ['to=/cb#code=S1', `to=/cb#code=${R}`],
    ['saw #code=S1 here', `saw #code=${R} here`],
    ['GET /docs#section', 'GET /docs#section'],
    ['// #region setup', '// #region setup'],
    ['//#region', '//#region'],
  ])('%s', (input, expected) => {
    expect(sanitizeErrorMessage(input)).toBe(expected);
  });
});

describe('Refresh and the other URL headers (round 3)', () => {
  it.each([
    ['5; url=https://a/p?code=S1', `5; url=https://a/p?code=${R}`],
    ['0; https://a/cb?code=S1', `0; https://a/cb?code=${R}`],
    ["0; url=https://a/cb?code=S1&n=O'B", `0; url=https://a/cb?code=${R}&n=O'B`],
    ['0;URL = "https://a/cb?key=S1"', `0;URL = "https://a/cb?key=${R}"`],
    ["0,url='https://a/cb?key=S1'  ", `0,url='https://a/cb?key=${R}'  `],
    ['1.5 https://a/cb?key=S1', `1.5 https://a/cb?key=${R}`],
    ['  3 ;  url=/cb;key=S1', `  3 ;  url=/cb;key=${R}`],
    ['.5;url=https://a/p?code=S1', `.5;url=https://a/p?code=${R}`],
    ['.5 https://a/p?key=S1', `.5 https://a/p?key=${R}`],
    ['https://a/p?code=S1', `https://a/p?code=${R}`],
    ['/p?key=S1&a=1', `/p?key=${R}&a=1`],
  ])('Refresh %j', (input, expected) => {
    expect(sanitizeHeaders({ Refresh: input }).Refresh).toBe(expected);
  });

  it.each([
    '5',
    '5;',
    '5; url=',
    'soon',
    '',
    '5; url="',
    ' ',
  ])('Refresh %j is left alone', (input) => {
    expect(sanitizeHeaders({ Refresh: input }).Refresh).toBe(input);
  });

  it.each([
    ['x[code][]=S1', `x[code][]=${R}`],
    ['code[0][]=S1', `code[0][]=${R}`],
    ['a[code][0]=S1', `a[code][0]=${R}`],
  ])('every bracket segment of a query name counts: %s', (pair, expected) => {
    expect(sanitizeUrl(`https://a.com/?${pair}&n=1`)).toBe(`https://a.com/?${expected}&n=1`);
  });

  it('x-original-uri and x-envoy-original-path are URL headers', () => {
    const out = sanitizeHeaders({
      'X-Original-URI': '/cb?code=S1&a=1',
      'x-envoy-original-path': '/p?key=S2',
    });
    expect(out['X-Original-URI']).toBe(`/cb?code=${R}&a=1`);
    expect(out['x-envoy-original-path']).toBe(`/p?key=${R}`);
  });

  it('the X-Forwarded-Url / -Path / -Prefix proxy hints are URL headers', () => {
    const out = sanitizeHeaders({
      'X-Forwarded-Url': 'https://a/?code=S1',
      'X-Forwarded-Path': '/x?code=S2',
      'x-forwarded-prefix': '/app;key=S3',
    });
    expect(out['X-Forwarded-Url']).toBe(`https://a/?code=${R}`);
    expect(out['X-Forwarded-Path']).toBe(`/x?code=${R}`);
    expect(out['x-forwarded-prefix']).toBe(`/app;key=${R}`);
  });

  it(
    'Refresh is linear in the number of blanks (ratio, not wall clock)',
    () => {
      const build = (n: number): string => `0;${' '.repeat(n)}url${' '.repeat(n)}`;
      expect(sanitizeHeaders({ Refresh: build(1000) }).Refresh).toBe(build(1000));
      expectLinearIn(build, (value) => void sanitizeHeaders({ Refresh: value }), 400_000);
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

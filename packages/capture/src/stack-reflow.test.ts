import { SCRUB_INPUT_LIMIT, scrubStackTextBounded, setStackAppRoot } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpuNowMs, defaultCpuClock } from './cpu-clock.test-helper';
import { scrubStackLikeText, scrubStackLikeTextOverBound, scrubTokens } from './stack-reflow';

const R = 'data:%3Credacted%3E';
const SECRET_URL = 'https://user:pw123@h.example/app.js?token=QSECRET';
const f1 = `at boom (${SECRET_URL}:3:9)`;
const f2 = 'at main (https://h.example/app.js:10:5)';
const leaks = (out: string | undefined): void => {
  expect(out).toBeDefined();
  expect(out).not.toContain('pw123');
  expect(out).not.toContain('QSECRET');
};

describe('scrubStackLikeText: prefixed lines', () => {
  it('scrubs a frame behind a logger prefix and keeps the prefix', () => {
    const out = scrubStackLikeText(`[ERROR] 12:00:01    ${f1}`);
    leaks(out);
    expect(out?.startsWith('[ERROR] 12:00:01    at boom (')).toBe(true);
    expect(out).toContain('h.example');
  });

  it('a whole prefixed stack, line by line, matches the unprefixed scrub frame for frame', () => {
    const lines = ['Error: boom', `    ${f1}`, `    ${f2}`];
    const plain = scrubStackTextBounded(lines.join('\n')).split('\n');
    const prefixed = scrubStackLikeText(
      ['[app] Error: boom', `[app]     ${f1}`, `[app]     ${f2}`].join('\n'),
    ) as string;
    leaks(prefixed);
    expect(prefixed.split('\n')).toEqual([
      '[app] Error: boom',
      `[app]     ${plain[1]?.trimStart()}`,
      `[app]     ${plain[2]?.trimStart()}`,
    ]);
  });

  it('a tab is an indent too, and CRLF line ends are kept', () => {
    const out = scrubStackLikeText(`[app]\t${f1}\r\n[app]\t${f2}\r\n`);
    leaks(out);
    expect(out?.split('\r\n').length).toBe(3);
    expect(out?.startsWith('[app]\tat boom (')).toBe(true);
    expect(out?.endsWith('\r\n')).toBe(true);
  });

  it('a prefixed frame beside a clean one in the same text', () => {
    const out = scrubStackLikeText(`Error: x\n    ${f2}\n[app]     ${f1}`);
    leaks(out);
    expect(out?.split('\n')[1]).toBe('    at main (https://h.example/app.js:10:5)');
  });

  it('a prefixed data: frame spanning lines is redacted whole (fail-closed)', () => {
    const text = [
      '[app] Error: boom',
      '[app]     at boom (data:text/javascript,const token = "SECRET";',
      "[app] export function boom(){ throw new Error('boom') }:2:35)",
      `[app]     ${f2}`,
    ].join('\n');
    const out = scrubStackLikeText(text);
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET');
    expect(out).toContain(R);
    expect(out).toContain('https://h.example/app.js:10:5');
  });

  it('does not treat a single space before a lone frame as a prefix (prose)', () => {
    expect(scrubStackLikeText(`stopped ${f2}`)).toBeUndefined();
    expect(scrubStackLikeText(`[app] ${f1}`)).toBeUndefined();
  });

  it('an indent of exactly two blanks is an indent', () => {
    const out = scrubStackLikeText(`[app]  ${f1}`);
    leaks(out);
  });

  it('a line mixing a non-frame `at` head with the frame is left alone (documented limit)', () => {
    expect(scrubStackLikeText(`[app]    at step 3 ${f1}`)).toBeUndefined();
  });

  it('needs the frame to be a frame (a time or a word after an indent is not)', () => {
    expect(scrubStackLikeText('[app]    at 10:30:45')).toBeUndefined();
    expect(scrubStackLikeText('[app]    at the end of the day')).toBeUndefined();
    expect(scrubStackLikeText('[app]    at foo (12:34:56)')).toBeUndefined();
  });

  it('leaves text after the last frame on its line as a documented limit (not a frame, not rewritten)', () => {
    expect(scrubStackLikeText(`[app]    ${f1} +3ms`)).toBeUndefined();
  });
});

describe('scrubStackLikeText: a prefix that is itself a frame, and escapes that hold no stack', () => {
  it('shows the scrubber a prefix holding an `@` (an fn@url frame behind a logger prefix)', () => {
    const out = scrubStackLikeText(
      '[ERROR] foo@https://x.example/a.js?token=SECRET3:1:2    at g (/b.js:3:4)\n    at h (/c.js:5:6)',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET3');
    expect(out?.endsWith('\n    at h (/c.js:5:6)')).toBe(true);
    expect(out).toContain('    at g (/b.js:3:4)');
  });

  it('a prefix without an `@` is not shown to the scrubber and comes back as written', () => {
    const out = scrubStackLikeText('[app] ?token=KEEP    at g (/b.js:3:4)\n    at h (/c.js:5:6)');
    expect(out).toContain('[app] ?token=KEEP    at g');
  });

  it('a literal `\\n` inside a URL is no break: the single line is judged as written', () => {
    for (const text of [
      '    at f (https://x.example/a.js?token=SECRET4&q=1:2:3\\nfoo:1:2)',
      'f@https://x.example/a.js?token=SECRET4&m=\\nat x:1:2',
    ]) {
      const out = scrubStackLikeText(text);
      expect(out).toBeDefined();
      expect(out).not.toContain('SECRET4');
    }
  });

  it('frames flattened after the closing quote are scrubbed too', () => {
    const out = scrubStackLikeText(
      '"E\\n    at f (/a.js:1:2)" then at g (https://x.example/a.js?token=SECRET5:3:4) at h (/c.js:5:6)',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET5');
    expect(out?.startsWith('"E\\n    at f (/a.js:1:2)" then at g (')).toBe(true);
  });
});

describe('scrubStackLikeText: review findings on PR 727', () => {
  it('a quote inside a frame URL (not followed by a separator) does not close the escaped stack string', () => {
    const out = scrubStackLikeText(
      '"Error: x\\n    at f (https://h.example/a.js?x=1:2:3\'&token=SECRET6:3:4)"',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET6');
    expect(out?.endsWith('"')).toBe(true);
  });

  it('a quote that does close the string still does, before each separator the value around it may use', () => {
    for (const after of ['', ',"code":5}', '}', ']', ': 1', ' + more', ')', '\t']) {
      const text = `"Error: x\\n    at f (/a.js:1:2)"${after}`;
      expect((scrubStackLikeText(text) ?? text).endsWith(`"${after}`)).toBe(true);
    }
  });

  it('a very long run of plain lines before a flattened stack is laid out without an argument spread', () => {
    const out = scrubStackLikeText(`${'x\n'.repeat(160000)}at f (/a.js:1:2)  at g (/b.js:3:4)`);
    expect(out).toBeDefined();
    expect((out as string).length).toBeGreaterThan(320000);
  });

  it('an over-bound cut inside a path holding " at " goes back to the frame before it', () => {
    const t = `Error: ${'m'.repeat(100)}\n    at e (/a.js:1:2)\n    at f (/home/alice/look at files/a.js:1:2)`;
    const out = scrubStackLikeTextOverBound(t, t.indexOf('files') + 2)?.trimEnd();
    expect(out).toBe(`Error: ${'m'.repeat(100)}\n    at e (/a.js:1:2)`);
    const flat = `Error: x at e (/a.js:1:2)  at f (/home/alice/look at files/a.js:1:2)`;
    expect(scrubStackLikeTextOverBound(flat, flat.indexOf('files') + 2)?.trimEnd()).toBe(
      'Error: x at e (/a.js:1:2)',
    );
  });

  it('an over-bound cut at a prose line keeps the line before it (only an open frame sends the cut back)', () => {
    const t = `Error: x\nthe cat sat at home with a long tail`;
    expect(scrubStackLikeTextOverBound(t, t.indexOf('home') + 2)).toBe('Error: x\nthe cat sat');
  });

  it('an over-bound cut at a line break keeps a prose line holding " at " (only a cut ON the ` at ` looks back)', () => {
    const t = `Error: x\nthe cat sat at home\nmore words here and there`;
    expect(scrubStackLikeTextOverBound(t, t.indexOf('more') + 4)).toBe(
      'Error: x\nthe cat sat at home',
    );
  });

  it('an over-bound cut inside an escaped stack goes back to the open frame, not past the escaped break before it', () => {
    const t = `Error: x\\n    at e (/a.js:1:2)\\n    at f (/home/alice/look at files/a.js:1:2)`;
    const out = scrubStackLikeTextOverBound(t, t.indexOf('files') + 2)?.trimEnd();
    expect(out).toBe('Error: x\\n    at e (/a.js:1:2)\\n');
  });

  it('terminates when the head starts with " at " and holds no line break (the search clamps to index 0)', () => {
    for (const text of [' at a at b at c', ' at a at b', '  at a at b at c', ' at  at  at  at x']) {
      for (let limit = 3; limit <= text.length; limit++) {
        scrubStackLikeTextOverBound(text, limit);
      }
    }
    expect(scrubStackLikeTextOverBound(' at a at b', 8)).toBeUndefined();
  });

  it('an over-bound cut after a closed frame (even behind two blanks) keeps that frame', () => {
    const t = `Error: x at e (/a.js:1:2)  at f (/b.js:3:4)  at g (/c.js:5:6)`;
    const out = scrubStackLikeTextOverBound(t, t.indexOf('at g') + 3);
    expect(out).toContain('at f (/b.js:3:4)');
    expect(out).not.toContain('at g');
  });
});

describe('scrubStackLikeText: unindented frames (a trimmed stack)', () => {
  it('scrubs frames the logger trimmed, one per line or alone, and keeps them unindented', () => {
    const out = scrubStackLikeText(`Error: boom\n${f1}\n${f2}`);
    leaks(out);
    expect(out?.split('\n')[1]?.startsWith('at boom (')).toBe(true);
    expect(out?.split('\n')[2]).toBe(f2);
    leaks(scrubStackLikeText(f1));
    leaks(scrubStackLikeText(`${f1}\r\n`));
  });

  it('a frame-shaped sentence is still prose when it does not start the line', () => {
    expect(scrubStackLikeText(`stopped ${f2}`)).toBeUndefined();
  });
});

describe('scrubStackLikeText: flattened onto one line', () => {
  it('scrubs two frames joined by a space, and writes them back with the same spacing', () => {
    const out = scrubStackLikeText(`Error: boom ${f1} ${f2}`);
    leaks(out);
    expect(out?.startsWith('Error: boom at boom (')).toBe(true);
    expect(out?.endsWith(' at main (https://h.example/app.js:10:5)')).toBe(true);
    expect(out).not.toContain('\n');
  });

  it('keeps a different separator width and a leading frame', () => {
    const out = scrubStackLikeText(`    ${f2}  ${f1}`);
    leaks(out);
    expect(out?.startsWith('    at main (')).toBe(true);
    expect(out).toContain(' at boom (');
    expect(out).toContain(')  at boom');
  });

  it('flattened bare-location frames', () => {
    const out = scrubStackLikeText(
      'x at https://h.example/a.js?token=QSECRET:1:2 at https://h.example/b.js:3:4',
    );
    expect(out).not.toContain('QSECRET');
  });

  it('bare-location frames ending in the digits 0 and 9 are frames', () => {
    for (const col of ['0', '9']) {
      const out = scrubStackLikeText(
        `x at https://h.example/a.js?token=QSECRET:1:${col} at https://h.example/b.js:3:${col}`,
      );
      expect(out).not.toContain('QSECRET');
    }
  });

  it('a lone frame inside a sentence is prose, and so is a sentence with several `at` words', () => {
    expect(scrubStackLikeText(`we stopped ${f2} and left`)).toBeUndefined();
    expect(scrubStackLikeText('look at that, at the end, at 10:30:45')).toBeUndefined();
    expect(scrubStackLikeText('a cat at home, that format at noon')).toBeUndefined();
  });

  it('a non-frame head between frames still lands on its own line and comes back whole', () => {
    const text = `Error: stopped at step 3 ${f1} ${f2}`;
    const out = scrubStackLikeText(text);
    leaks(out);
    expect(out?.startsWith('Error: stopped at step 3 at boom (')).toBe(true);
  });

  it('data: frame flattened keeps its redaction and drops the body', () => {
    const out = scrubStackLikeText(
      `Error: x at boom (data:text/javascript,const token = "SECRET";export function boom(){}:2:35) ${f2}`,
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET');
    expect(out).toContain(R);
  });
});

// The work, not the clock (a loaded machine makes timings meaningless): the characters the native searches walk, summed over every `indexOf` /
// `lastIndexOf` the scan makes. Linear means 4x the input walks about 4x as much; a quadratic scan would walk 16x.
const searchWork = (text: string, scrub: (t: string) => unknown = scrubStackLikeText): number => {
  const proto = String.prototype as unknown as Record<string, (...args: never[]) => number>;
  const indexOf = proto.indexOf as (...args: never[]) => number;
  const lastIndexOf = proto.lastIndexOf as (...args: never[]) => number;
  let walked = 0;
  proto.indexOf = function (this: string, needle: string, from = 0) {
    const at = (indexOf as unknown as (...a: unknown[]) => number).call(this, needle, from);
    walked += (at < 0 ? this.length : at) - from;
    return at;
  } as never;
  proto.lastIndexOf = function (this: string, needle: string, from = this.length) {
    const at = (lastIndexOf as unknown as (...a: unknown[]) => number).call(this, needle, from);
    walked += at < 0 ? from : from - at;
    return at;
  } as never;
  try {
    scrub(text);
  } finally {
    proto.indexOf = indexOf;
    proto.lastIndexOf = lastIndexOf;
  }
  return walked;
};

describe('scrubStackLikeText: a data: body is one unit (review of PR 727)', () => {
  it('a frame-shaped run inside a data: body is not a frame of its own', () => {
    for (const body of [
      'const token="Q:1:2) at QSECRET (/p/a.js:1:2) x";throw 0;',
      'x:1:2) at QSECRET',
      'const token="QSECRET at y:1:2)";',
    ]) {
      const out = scrubStackLikeText(
        `Error: boom\n    at boom (data:text/javascript,${body}:2:35)`,
      );
      expect(out).toBeDefined();
      expect(out).not.toContain('QSECRET');
    }
  });

  it('a lone data: frame behind prose is scrubbed whole', () => {
    const out = scrubStackLikeText('note at f (data:text/javascript,QSECRET:1:2)');
    expect(out).toBeDefined();
    expect(out).not.toContain('QSECRET');
  });

  it('frames before a data: frame are kept, what follows it joins its body', () => {
    const out = scrubStackLikeText(
      'Error: x  at a (/a.js:1:2)  at b (data:text/javascript,QSECRET:3:4)  at c (/c.js:5:6)',
    );
    expect(out).toContain('at a (/a.js:1:2)');
    expect(out).not.toContain('QSECRET');
  });

  it('a data: frame on an earlier line does not swallow the frames of a later flattened line', () => {
    const out = scrubStackLikeText(
      'Error: x\n    at a (data:text/javascript,Q:1:2)\nfoo  at f (https://u:SECRETPW@h.example/a.js:1:2)  at g (/b.js:3:4)',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRETPW');
    expect(out).toContain('  at g (/b.js:3:4)');
  });

  it('flattened frames before and after a data: line are still split (a data: elsewhere swallows nothing)', () => {
    const flat = 'Error: x at a (https://u:SECRETPW@h.example/a.js:1:2) at b (/b.js:3:4)';
    for (const text of [
      `${flat}\n    at z (data:text/javascript,Q:1:2)`,
      `    at z (data:text/javascript,Q:1:2)\n${flat}`,
    ]) {
      const out = scrubStackLikeText(text);
      expect(out).toBeDefined();
      expect(out).not.toContain('SECRETPW');
    }
  });

  it('a data: before the frames (in the same line) swallows none of them', () => {
    const out = scrubStackLikeText(
      'see data: x at a (https://u:SECRETPW@h.example/a.js:1:2) at b (/b.js:3:4)',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRETPW');
  });

  it('a data: on a later line does not make a single prose frame a stack', () => {
    expect(scrubStackLikeText('see at f (/a.js:1:2)\ndata: x')).toBeUndefined();
    expect(scrubStackLikeText('see at f (/a.js:1:2)\nnext (data:x)')).toBeUndefined();
  });

  it('a quote followed by a plus inside a URL does not close the string', () => {
    const out = scrubStackLikeText(
      '"Error: x\\n    at f (https://h.example/a.js?x=1:2:3\'+x&token=SECRET7:3:4)"',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET7');
  });

  it('many flattened lines before one far data: stay linear', () => {
    const line = 'x  at a (/a.js:1:2)  at b (/b.js:3:4)\n';
    const work = (n: number) => searchWork(`${line.repeat(n)}at q (data:x:1:2)`);
    expect(work(8000) / Math.max(work(2000), 1)).toBeLessThan(6);
  });
});

describe('scrubStackLikeText: review round 2 of PR 727', () => {
  it('DATA: (any case, the scrubber reads the scheme case-insensitively) is one unit with its frame', () => {
    for (const scheme of ['DATA:', 'Data:', 'data:']) {
      const out = scrubStackLikeText(
        `Error: x\n    at f (${scheme}text/javascript,x:1:2) at QSECRET (/p/a.js:1:2)`,
      );
      expect(out).toBeDefined();
      expect(out).not.toContain('QSECRET');
    }
  });

  it('an upper-case DATA: past the bound is cut like a data:', () => {
    const t = `Error: x\n    at e (/a.js:1:2)\n    at f (DATA:text/javascript,Q at QSECRET:1:2) ${'x'.repeat(50)}`;
    const out = scrubStackLikeTextOverBound(t, t.length - 5);
    expect(out).toBeDefined();
    expect(out).not.toContain('QSECRET');
    expect(out).not.toContain('DATA');
    expect(out).toContain('at e (/a.js:1:2)');
  });

  it('a "data:" inside another word (metadata:) is no data scheme: a prose frame stays as written', () => {
    expect(
      scrubStackLikeText('stopped at f (https://h.example/metadata:?token=KEEP:1:2)'),
    ).toBeUndefined();
  });

  it('a word character before data: (a digit, a capital, an underscore) is no scheme either', () => {
    for (const word of ['9data:', 'Xdata:', '_data:']) {
      expect(
        scrubStackLikeText(`stopped at f (https://h.example/${word}?token=KEEP:1:2)`),
      ).toBeUndefined();
    }
  });

  it('a quote and another separator-like character followed by a quote does not close the string', () => {
    const out = scrubStackLikeText(
      '"Error: x\\n    at f (https://h.example/a.js?x=1:2:3\'&\\"token=SECRET9:3:4)"',
    );
    expect(out).not.toContain('SECRET9');
  });

  it('an over-bound cut keeps frames without parentheses (nothing open)', () => {
    const t = 'Error: x at /a.js:1:2 at /b.js:3:4 at /c.js:5:6';
    const out = scrubStackLikeTextOverBound(t, t.indexOf('/c.js') + 3);
    expect(out).toContain('at /b.js:3:4');
    expect(out).not.toContain('/c.js');
  });

  it('a quote and a comma followed by URL content does not close the escaped string', () => {
    const out = scrubStackLikeText(
      '"Error: x\\n    at f (https://h.example/a.js?x=1:2:3\',&token=SECRET8:3:4)"',
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET8');
    const bare = '"Error: x\\n    at /a.js:1:2"';
    expect((scrubStackLikeText(bare) ?? bare).endsWith('/a.js:1:2"')).toBe(true);
    for (const after of [',"code":5}', ', "a": 1', ',{', ',[', ': "x"', ': {']) {
      const text = `"Error: x\\n    at f (/a.js:1:2)"${after}`;
      expect((scrubStackLikeText(text) ?? text).endsWith(`"${after}`)).toBe(true);
    }
  });

  it('an over-bound cut never keeps a frame whose parenthesis is open (the path may go on past the cut)', () => {
    const t = '    at f (/home/alice/project/look:1:2 at files/a.js:3:4)';
    const out = scrubStackLikeTextOverBound(`Error: ${'m'.repeat(30)}\n${t}`, t.length + 40 - 10);
    expect(out).toBeDefined();
    expect(out).not.toContain('alice');
    expect(out).not.toContain('at f');
  });
});

describe('scrubStackLikeText: narrow review of PR 727', () => {
  it('the last frame of an escaped stack string is scrubbed whatever follows its closing quote', () => {
    const frame = 'at f (https://h.example/a.js?token=SECRET10:1:2)';
    const base = scrubStackLikeText(`"E\\n    ${frame}"`) as string;
    expect(base).not.toContain('SECRET10');
    for (const tail of [',5]', ';', ',null]', ',true}', ',', ';x:5', ';a:1 b:2', ',false']) {
      const out = scrubStackLikeText(`"E\\n    ${frame}"${tail}`);
      expect(out).toBe(base + tail);
    }
  });

  it('an earlier quote that is not a boundary does not hide a later closing one', () => {
    const out = scrubStackLikeText(
      '"E\\n    at f (https://h.example/a.js?x=1:2:3\'+x&token=SECRET11:3:4)",5]',
    );
    expect(out).not.toContain('SECRET11');
    expect(out?.endsWith('",5]')).toBe(true);
  });

  it('with no quote at a boundary, text after the last quote that holds more of the stack is scrubbed with it (no fallback quote)', () => {
    for (const [text, secret] of [
      [
        "Error: x\\n    at f (/a.js:1:2)\\n    at data:text/javascript,var t='10:30:45'+SECRETBODY;:3:4",
        'SECRETBODY',
      ],
      ['Error: x\\n    at g (data:text/javascript,var a={x:1:2"+SECRETBODY+"};:3:4)', 'SECRETBODY'],
      [
        "Error: x\\n    at f (/a.js:1:2)\\n    at h (https://x.example/c.js?a=1:5:6)'&token=SECRETTOK:5:6)",
        'SECRETTOK',
      ],
      [
        "Error: x\\n    at f (/a.js:1:2)\\n    at h (/c.js:5:6)'x at i (https://x.example/d.js?token=SECRETTOK:7:8)",
        'SECRETTOK',
      ],
      [
        "Error: x\\n    at f (/a.js:1:2)\\n    at h (/c.js:5:6)'x  at i (https://x.example/d.js?token=SECRETTOK:7:8)'x at j (https://x.example/e.js?token=SECRETTOK2:7:8)",
        'SECRETTOK2',
      ],
    ] as const) {
      const out = scrubStackLikeText(text);
      expect(out).toBeDefined();
      expect(out).not.toContain(secret);
    }
  });

  it('a data: that opens no location (a property, a bracketed word) splits nothing', () => {
    for (const mid of ['{ data: 1, [cause]: Error: y', 'at g [data: x]']) {
      const out = scrubStackLikeText(
        `E at f (https://h.example/a.js?token=SECRET12:1:2) ${mid} at h (https://h.example/b.js?token=SECRET13:5:6) at i (https://h.example/c.js?token=SECRET14:7:8)`,
      );
      expect(out).toBeDefined();
      for (const n of [12, 13, 14]) expect(out).not.toContain(`SECRET${n}`);
    }
  });

  it('prose that says "at data:<path>" is not a stack', () => {
    for (const text of [
      'stored at data:/var/db and ok',
      'Volume mounted at data:/mnt/vol1 is full',
      'see the value at data:/users/12',
      'look at data:,hello',
    ]) {
      expect(scrubStackLikeText(text)).toBeUndefined();
    }
  });

  it('a data: location after "(", "@" or file:/// still opens a body', () => {
    for (const open of ['(data:', '( data:', '(file:///data:', '(//data:']) {
      const out = scrubStackLikeText(
        `Error: x\n    at f ${open}text/javascript,Q at QSECRET (/p/a.js:1:2) x:2:3)`,
      );
      expect(out).not.toContain('QSECRET');
    }
  });
});

describe('scrubStackLikeText: the end of an escaped string is found through escaping (review of 57637de8d)', () => {
  const J = (x: unknown) => JSON.stringify(x);
  const stack = (...frames: string[]) =>
    ['Error: boom', ...frames.map((f) => `    ${f}`)].join('\n');
  const noLeak = (text: string, secret: string) => {
    // `undefined` is "leave as written": it must then hold nothing to hide
    expect(scrubStackLikeText(text) ?? text).not.toContain(secret);
  };

  it("a quote inside a data: body or URL query (JSON leaves ' unescaped) is not the end, whatever follows it", () => {
    const f = 'at f (/app/a.js:1:2)';
    noLeak(
      J(stack(f, "at g (data:text/javascript,var t='10:30:45';var k='SECRETB';throw 1:1:30)")),
      'SECRETB',
    );
    noLeak(J(stack(f, "at data:text/javascript,var a=['1:2:3',false,'SECRETA']:5:6")), 'SECRETA');
    noLeak(J(stack(f, "at g (data:text/javascript,f('1:2:3',null,'SECRETC'):1:30)")), 'SECRETC');
    noLeak(J(stack(f, "at g (data:text/javascript,f('1:2:3',5,'SECRETD'):1:30)")), 'SECRETD');
    noLeak(J(stack(f, "at g (data:text/javascript,f('1:2:3');k='SECRETF':1:30)")), 'SECRETF');
    noLeak(J(stack(f, "at g (data:text/javascript,f('1:2:3') + 'SECRETG':1:30)")), 'SECRETG');
    noLeak(
      J({ msg: stack(f, "at data:text/javascript,var a=['1:2:3',false,'SECRETI']:5:6"), code: 5 }),
      'SECRETI',
    );
    noLeak(J(stack(f, "at g (app://bundle/a.js?v='1:2:3';token=SECRETK:5:6)")), 'SECRETK');
  });

  it('a single-quoted (util.inspect) stack ends at its own unescaped quote, a " inside is not one', () => {
    const body = stack(
      'at f (/app/a.js:1:2)',
      'at g (data:text/javascript,f("1:2:3",false,"SECRETJ"):1:30)',
    );
    noLeak(`'${body.split('\n').join('\\n')}'`, 'SECRETJ');
  });

  it('a single frame, behind whatever tail, is scrubbed (the tail is outside the string)', () => {
    const one = J(stack('at g (https://h.example/a.js?token=SECRETQ:5:6)'));
    for (const tail of [
      '.',
      ',5]',
      '!',
      ',-1]',
      '+x',
      '|',
      '>',
      '/',
      ';',
      ' + "x"',
      '=',
      '&',
      ':x',
      ',x',
    ]) {
      noLeak(`${one}${tail}`, 'SECRETQ');
    }
    for (const wrap of [
      (s: string) => `failed with ${s}.`,
      (s: string) => `{"e":${s},"n":-1}`,
      (s: string) => `[${s},-1]`,
    ]) {
      noLeak(wrap(J(stack('at g (https://h.example/a.js?token=SECRETW:5:6)'))), 'SECRETW');
    }
  });

  it('two frames behind the tails the old limit left alone are scrubbed and the tail is kept', () => {
    const two = J(stack('at f (/app/a.js:1:2)', 'at g (https://h.example/a.js?token=SECRETP:5:6)'));
    for (const tail of ['+x', '.', '/', '|', '>', '.concat("q r")', ', "k": 1']) {
      const out = scrubStackLikeText(`${two}${tail}`);
      expect(out).toBeDefined();
      expect(out).not.toContain('SECRETP');
      expect(out?.endsWith(`)"${tail}`)).toBe(true);
    }
  });

  it('a tail the old boundary set took for a boundary, inside a frame, is not an end', () => {
    for (const inner of [';', ',5', ',t', ',f', ',n', ')', '}']) {
      noLeak(
        J(stack('at f (/a.js:1:2)', `at g (https://h/a.js?r=1:2:3'${inner}&token=SECRETX:5:6)`)),
        'SECRETX',
      );
    }
  });

  it('an escaped quote inside the string (JSON \\" or inspect \\\') is not its end', () => {
    const msg = J(
      stack('at f (https://h.example/a.js?token=SECRETY:1:2)').replace('boom', 'said "hi" ok'),
    );
    noLeak(`${msg},5]`, 'SECRETY');
    expect(scrubStackLikeText(`${msg},5]`)?.endsWith('"hi" ok'.length > 0 ? ',5]' : '')).toBe(true);
    noLeak("'Error: it\\'s\\n    at f (https://h.example/a.js?token=SECRETY2:1:2)',5]", 'SECRETY2');
  });

  it('a message holding the other kind of quote (it\'s, "hi") still ends at its own string\'s quote, or fails closed', () => {
    const frame = 'at f (https://h.example/a.js?token=SECRETM:1:2)';
    noLeak(`{"m":"it's fine\\n    ${frame}","code":5}`, 'SECRETM');
    noLeak(`'said "hi"\\n    ${frame}',5]`, 'SECRETM');
    noLeak(`{"m":"it's\\n    ${frame}","n":"it's"}`, 'SECRETM');
    // the later of the candidates wins: the tail it leaves unscrubbed is the shorter one
    const out = scrubStackLikeText(`["it's","Error: x\\n    ${frame}","b",'c']`);
    expect(out).not.toContain('SECRETM');
  });

  it('the latest candidate end wins; a second data: opener behind the close fails closed', () => {
    const frame = "at f (https://h.example/a.js?x='y&token=SECRETR:1:2)";
    noLeak(J(`it's\n    ${frame}`), 'SECRETR');
    noLeak(
      'Error: "x"\\n    at f (/a.js:1:2)\\n    at g (data:text/javascript,y="z"(data:text/javascript,SECRETD):1:1)',
      'SECRETD',
    );
  });

  it('an apostrophe in the message and in the last frame path does not end the string inside the frame', () => {
    noLeak(
      "[app] ERROR can't load: Error: boom\\n    at g (https://cdn.example.com/it's/a.js?token=SECRETV:1:2)",
      'SECRETV',
    );
    noLeak("Error: can't\\nf@https://example.com/it's.js?token=SECRETV2:1:2", 'SECRETV2');
    noLeak(
      '`Error: it\'s "x"\\n    at g (https://example.com/it\'s/a.js?token=SECRETV3:1:2)`',
      'SECRETV3',
    );
  });

  it('a string that never closes fails closed; text after a closed literal is scrubbed for tokens', () => {
    const frame = 'at f (https://h.example/a.js?token=SECRETN:1:2)';
    expect(scrubStackLikeText(`"Error: x\\n    ${frame}`)).not.toContain('SECRETN');
    const out = scrubStackLikeText(
      `"Error: x\\n    ${frame}","u":"https://h.example/?token=SECRETO"`,
    );
    expect(out).not.toContain('SECRETN');
    expect(out).not.toContain('SECRETO');
    expect(out?.endsWith(',"u":"https://h.example/?token=%3Credacted%3E"')).toBe(true);
  });

  it('an unterminated or unquoted escaped stack is one string to its end (the last frame is scrubbed)', () => {
    noLeak('Error: x\\n    at f (https://h.example/a.js?token=SECRETU:1:2)', 'SECRETU');
    noLeak('"Error: x\\n    at f (https://h.example/a.js?token=SECRETU2:1:2)', 'SECRETU2');
  });

  it('escapes that hold no stack, with nothing for the scrubber to change, stay undefined (ordinary text)', () => {
    expect(scrubStackLikeText('{"m":"done\\nat noon"}')).toBeUndefined();
    expect(scrubStackLikeText('"a:1:2\\nbar"')).toBeUndefined();
  });

  it('escaped stack text is stable under a second pass', () => {
    const once = scrubStackLikeText(
      `${J(stack('at g (https://h.example/a.js?token=SECRETZ:5:6)'))}.`,
    ) as string;
    expect(scrubStackLikeText(once) ?? once).toBe(once);
  });
});

describe('scrubStackLikeText: JSON-escaped line breaks', () => {
  const stack = ['Error: boom', `    ${f1}`, `    ${f2}`].join('\n');
  const escaped = JSON.stringify(stack).slice(1, -1);

  it('scrubs a JSON-escaped V8 stack and keeps it escaped', () => {
    const out = scrubStackLikeText(escaped);
    leaks(out);
    expect(out).not.toContain('\n');
    expect(out?.startsWith('Error: boom\\n    at boom (')).toBe(true);
    // the same text the unescaped stack scrubs to
    expect(out).toBe(scrubStackTextBounded(stack).split('\n').join('\\n'));
  });

  it('scrubs the escaped stack inside a JSON.stringify of an object string', () => {
    const out = scrubStackLikeText(JSON.stringify({ stack }));
    leaks(out);
    expect(out?.startsWith('{"stack":"Error: boom\\n    at boom (')).toBe(true);
    expect(out?.endsWith(')"}')).toBe(true);
  });

  it('the last frame is scrubbed whole when the string closes after it (`"`, `"}`, `",...}`, a single quote)', () => {
    const last = 'at g (https://h.example/b.js?token=SECRET2:3:4)';
    const body = `Error: x\\n    at f (/a.js:1:2)\\n    ${last}`;
    for (const [wrap, expectedTail] of [
      [(t: string) => `"${t}"`, '"'],
      [(t: string) => `{"stack":"${t}"}`, '"}'],
      [(t: string) => `{"stack":"${t}","code":5,"n":"a\\nb"}`, '","code":5,"n":"a\\nb"}'],
      [(t: string) => `'${t}'`, "'"],
      [(t: string) => `[${"'"}${t}${"'"}, 1]`, "', 1]"],
    ] as const) {
      const out = scrubStackLikeText(wrap(body));
      expect(out).toBeDefined();
      expect(out).not.toContain('SECRET2');
      expect(out?.endsWith(`:3:4)${expectedTail}`)).toBe(true);
    }
  });

  it('a quote inside the last frame (a URL query) is skipped; the one after a position closes the string', () => {
    for (const q of ["'", '"']) {
      const body = `Error: x\\n    at f (/a.js:1:2)\\n    at g (https://h.example/b.js?x=\\${q}a&token=SECRET2:3:4)`;
      const out = scrubStackLikeText(`${q}${body}${q}`);
      expect(out).toBeDefined();
      expect(out).not.toContain('SECRET2');
      expect(out?.endsWith(`:3:4)${q}`)).toBe(true);
    }
  });

  it('the first closing quote ends the string, whichever kind it is', () => {
    const out = scrubStackLikeText(
      `{'stack':'Error: x\\n    at g (https://h.example/b.js?token=SECRET2:3:4)','b':"at h (/a.js:1:2)"}`,
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET2');
    expect(out?.endsWith(`:3:4)','b':"at h (/a.js:1:2)"}`)).toBe(true);
  });

  it("two escaped stack strings in one text: nothing leaks from either (the first one's tail is a documented limit)", () => {
    const out = scrubStackLikeText(
      `{"a":"Error\\n    at f (https://h.example/a.js?token=S1:1:2)","b":"Error\\n    at g (https://h.example/b.js?token=S2:3:4)"}`,
    );
    expect(out).toBeDefined();
    expect(out).not.toContain('S1');
    expect(out).not.toContain('S2');
    expect(out?.endsWith(':3:4)"}')).toBe(true);
  });

  it('a Firefox / Safari escaped string closed by a quote keeps its last position', () => {
    const out = scrubStackLikeText(
      `"boom@${SECRET_URL}:3:9\\nmain@https://h.example/b.js?token=SECRET2:3:4"`,
    );
    leaks(out);
    expect(out).not.toContain('SECRET2');
    expect(out?.endsWith(':3:4"')).toBe(true);
  });

  it('a quote that does not follow a position does not end the stack', () => {
    const out = scrubStackLikeText(
      `Error: "x"\\n    ${f1}\\n    at g ("name" https://h.example/b.js?token=SECRET2:3:4)`,
    );
    leaks(out);
    expect(out).not.toContain('SECRET2');
  });

  it('scrubs an escaped Firefox / Safari stack', () => {
    const out = scrubStackLikeText(
      `boom@${SECRET_URL}:3:9\\nglobal code@https://h.example/a.js:1:1`,
    );
    leaks(out);
    expect(out).toContain('\\nglobal code@https://h.example/a.js:1:1');
  });

  it('an escaped message line before an escaped Firefox stack', () => {
    const out = scrubStackLikeText(`Error: boom\\nboom@${SECRET_URL}:3:9`);
    leaks(out);
    expect(out?.startsWith('Error: boom\\nboom@')).toBe(true);
  });

  it('an escaped CRLF stack breaks the same way', () => {
    const out = scrubStackLikeText(`Error: boom\\r\\n    ${f1}\\r\\n    ${f2}`);
    leaks(out);
    expect(out).toContain('\\n    at main');
  });

  it('keeps a literal `\\n` that is not a break (a path, an escaped backslash) as it was', () => {
    const out = scrubStackLikeText(`C:\\new\\path\\nError: x\\n    ${f1}`);
    leaks(out);
    expect(out?.startsWith('C:\\new\\path\\nError: x\\n    at boom (')).toBe(true);
  });

  it('a double-escaped break (`\\\\n`) is not unescaped: its indented frame is read as a prefixed one', () => {
    const out = scrubStackLikeText(`Error: x\\\\n    ${f1}`);
    leaks(out);
    expect(out?.startsWith('Error: x\\\\n    at boom (')).toBe(true);
    // ... and without the indent it is a documented limit
    expect(scrubStackLikeText(`Error: x\\\\nat boom (${SECRET_URL}:3:9)`)).toBeUndefined();
  });

  it('a text that also holds real line breaks is not unescaped (an indented frame is read as prefixed, the escapes stay)', () => {
    const out = scrubStackLikeText(`Error: x\\n    ${f1}\nplain`);
    leaks(out);
    expect(out).toContain('Error: x\\n    at boom (');
    expect(out?.endsWith('\nplain')).toBe(true);
    expect(scrubStackLikeText(`Error: x\\nat ${f1.slice(3)}\nplain`)).toBeUndefined();
  });

  it("a break after a frame's `:line:col)` is a break (a trailing `Caused by:` line, no `at` or `@` after it)", () => {
    const out = scrubStackLikeText(`Error: x\\n    ${f1}\\nCaused by: y\\n${f2}`);
    leaks(out);
    expect(out).toContain('\\nCaused by: y\\n');
    leaks(scrubStackLikeText(`Error: x\\n    ${f1}\\nCaused by: y`));
    leaks(scrubStackLikeText(`${f1}\\nCaused by: y`));
  });

  it('a `\\r\\n` break after a frame (no `at` or `@` after it) is a break; a message ending in `r` keeps its letters', () => {
    const out = scrubStackLikeText(`Error: x\\r\\n    ${f1}\\r\\nCaused by: y`);
    leaks(out);
    expect(out).toContain('\\nCaused by: y');
    const word = scrubStackLikeText(`Error: wrong user\\n    ${f1}`);
    leaks(word);
    expect(word?.startsWith('Error: wrong user\\n    at boom (')).toBe(true);
  });

  it('a break before an `at ` line that is not a full frame (no position) is still a break', () => {
    const out = scrubStackLikeText(
      `Error: x\\n    at https://user:pw123@h.example/a.js?token=QSECRET\\n    at f (/a.js:1:2)`,
    );
    leaks(out);
    expect(out?.endsWith('\\n    at f (/a.js:1:2)')).toBe(true);
  });

  it('an escaped stack with flattened frames still scrubs', () => {
    const out = scrubStackLikeText(`Error: x\\n    ${f2} ${f1}`);
    leaks(out);
  });

  it('ordinary text with literal \\n (a JSON log line) is untouched', () => {
    for (const text of [
      '{"msg":"line one\\nline two","at":"home"}',
      'first\\nsecond\\nthird',
      'contact bob@example.com\\nthanks',
      'ran in 12:30:45\\nand then at noon',
      'paths C:\\new\\temp.txt',
      '\\n',
    ]) {
      expect(scrubStackLikeText(text)).toBeUndefined();
    }
  });
});

describe('scrubStackLikeText: other layouts and ordinary text', () => {
  it('one frame per line still scrubs (the unchanged layout)', () => {
    const out = scrubStackLikeText(`Error: boom\n    ${f1}\n    ${f2}`);
    leaks(out);
    expect(out).toBe(scrubStackTextBounded(`Error: boom\n    ${f1}\n    ${f2}`));
  });

  it('a Firefox stack one frame per line still scrubs', () => {
    leaks(scrubStackLikeText(`boom@${SECRET_URL}:3:9`));
  });

  it('is undefined for ordinary text, byte for byte the same decision as the line detector', () => {
    for (const text of [
      '',
      'hello world',
      'GET https://user:pw@h.example/a?token=abc 200 at 10:30:45',
      'mail bob@example.com:80:90 now',
      'ssh git@github.com:org/repo.git?token=abc',
      'at foo (12:34:56)',
      'look at the cat at home, that is what we saw at noon',
      'Error: x\nat least one source is required',
    ]) {
      expect(scrubStackLikeText(text)).toBeUndefined();
    }
  });

  it('never hands ordinary text to the scrubber', async () => {
    vi.resetModules();
    const scrub = vi.fn((t: string) => t);
    vi.doMock('@bugsee/core', async (original) => ({
      ...(await original<object>()),
      scrubStackTextBounded: scrub,
    }));
    const mod = await import('./stack-reflow');
    expect(mod.scrubStackLikeText('look at that, at the end, at 10:30:45')).toBeUndefined();
    expect(scrub).not.toHaveBeenCalled();
    // escaped breaks the scrubber is asked about all the same (fail closed); text it leaves as it was stays as written
    expect(mod.scrubStackLikeText('a\\nb\\nat noon')).toBeUndefined();
    expect(scrub).toHaveBeenCalledTimes(1);
    scrub.mockClear();
    // a decoded literal the layout reader does not know is still asked of the scrubber
    expect(mod.scrubStackLikeText('{"m":"done\\nat noon 10:30:45"}')).toBeUndefined();
    expect(scrub).toHaveBeenCalledTimes(1);
    scrub.mockClear();
    mod.scrubStackLikeText(`Error: x ${f1} ${f2}`);
    expect(scrub).toHaveBeenCalledTimes(1);
    vi.doUnmock('@bugsee/core');
    vi.resetModules();
  });

  it('handles the line the detector finds when a layout cut and a plain frame share a text', () => {
    const out = scrubStackLikeText(
      `Error: x ${f1} ${f2}\n    at z (https://h.example/z.js?token=QSECRET:1:2)`,
    );
    leaks(out);
  });
});

describe('scrubStackLikeTextOverBound', () => {
  it('cuts back to the last frame boundary within the limit and scrubs what is left', () => {
    const text = `Error: x ${f1} ${f2} ${f1} tail of the cut frame`;
    const limit = text.indexOf('tail');
    const out = scrubStackLikeTextOverBound(text, limit);
    leaks(out);
    expect(out?.endsWith(')')).toBe(true);
    expect((out?.match(/ at /g) ?? []).length).toBe(2);
  });

  it('cuts at a line break and at an escaped break as well', () => {
    const lineText = `[a]    ${f1}\n[a]    ${f2}\n[a]    at partial (htt`;
    const lines = scrubStackLikeTextOverBound(lineText, lineText.indexOf('partial') + 4);
    leaks(lines);
    expect(lines).not.toContain('partial');
    const escapedText = `Error: x\\n    ${f1}\\n    ${f2}\\n    at part`;
    const escaped = scrubStackLikeTextOverBound(escapedText, escapedText.indexOf('part') + 2);
    leaks(escaped);
    expect(escaped).not.toContain('part');
  });

  it('does not cut inside a Windows path whose `\\n` looks like a break', () => {
    const a = 'at a (C:\\\\Users\\\\alice\\\\proj\\\\src\\\\a.js:1:2)';
    const text = `Error: boom\\n    ${a}\\n    at f (C:\\Users\\alice\\proj\\src\\net\\client.js:1:2)\\n${'y'.repeat(50)}`;
    const cutAt = text.indexOf('client.js');
    const out = scrubStackLikeTextOverBound(text, cutAt);
    expect(out).toBeDefined();
    expect(out).not.toContain('alice\\proj\\src\\net');
    expect(out).not.toContain('net');
    expect(out).toContain('a.js:1:2)');
  });

  it('an escaped `\\\\n` (a backslash, then `\\n`) is no boundary', () => {
    const text = `Error: x\\n    at a (/a.js:1:2)\\n    at ok (/b.js:3:4) \\\\nat g (/c.js:5:6) ${'y'.repeat(60)}`;
    const out = scrubStackLikeTextOverBound(text, text.indexOf('g (/c') + 3);
    expect(out).toBeDefined();
    expect(out).toContain('at a (/a.js:1:2)');
    expect(out).not.toContain('at ok');
  });

  it('an escaped Firefox / Safari stack is cut at the break after a position (an escaped `\\r\\n` cuts earlier, never later)', () => {
    const lf = `boom@${SECRET_URL}:3:9\\nmain@https://h.example/a.js:1:1\\nlast@https://h.example/partial`;
    const crlf = lf.split('\\n').join('\\r\\n');
    // an escaped `\\r\\n` is no recognised break here: no cut (the caller's bounded scrubber then reads the head), never a leak
    const cut = scrubStackLikeTextOverBound(crlf, crlf.indexOf('partial') + 3);
    expect(cut === undefined || !cut.includes('pw123')).toBe(true);
    const out = scrubStackLikeTextOverBound(lf, lf.indexOf('partial') + 3);
    leaks(out);
    expect(out).not.toContain('last@');
    expect(out).toContain('main@https://h.example/a.js:1:1');
  });

  it('a closed `data:` frame still drops what follows it (the bounded scrubber cannot know the rest)', () => {
    const text = `Error: x\n    at h (data:text/javascript,x:1:2)\n    at ok (/a.js:3:4)\nmore ${'y'.repeat(80)}`;
    const out = scrubStackLikeTextOverBound(text, 120);
    expect(out).not.toContain('data');
    expect(out).not.toContain('at ok');
    const before = `Error: x\n    at first (/a.js:1:2)\n    at h (data:text/javascript,x:1:2)\n    at ok (/a.js:3:4)\nmore ${'y'.repeat(80)}`;
    const kept = scrubStackLikeTextOverBound(before, 160);
    expect(kept).toContain('at first');
    expect(kept).not.toContain('at ok');
  });

  it('drops everything from the first `data:` (the bounded scrubber does), even a body line shaped like a frame', () => {
    const text = `Error: x\n    at ok (/a.js:1:2)\n    at h (data:text/javascript,const t = "SECRET";\n    at fake (/a.js:3:4)\nmore ${'y'.repeat(80)}`;
    const out = scrubStackLikeTextOverBound(text, 160);
    expect(out).toBeDefined();
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('fake');
    expect(out).toContain('at ok');
  });

  it('is undefined only when the head holds no place a frame can start (the caller then takes the bounded scrubber)', () => {
    expect(scrubStackLikeTextOverBound('x'.repeat(100), 50)).toBeUndefined();
    expect(scrubStackLikeTextOverBound(`\n${'x'.repeat(100)}`, 50)).toBeUndefined();
  });

  it('what is cut is scrubbed by the bounded scrubber when no layout reads a stack in it (never the whole text again)', () => {
    // one prefixed frame, a lone frame behind a single space, a `data:` body: no layout reads a stack before the cut, yet nothing of the cut unit may ship
    const filler = 'm'.repeat(200);
    for (const [text, secret] of [
      [`[ERROR] boom  at f (data:text/javascript,SECRETBODY${'x'.repeat(100)}:1:2)`, 'SECRETBODY'],
      [`Error: ${filler} at f (https://bob:SECRETPASSWORD@x.example/a.js:1:2)`, 'SECRETPASSWORD'],
      [
        `"Error: ${filler}\\n    at f (https://bob:SECRETPASSWORD@x.example/a.js:1:2)`,
        'SECRETPASSWORD',
      ],
    ] as const) {
      const cut = text.indexOf('bob') >= 0 ? text.indexOf('bob') + 6 : 80;
      const out = scrubStackLikeTextOverBound(text, cut);
      expect(out).toBeDefined();
      expect(out).not.toContain(secret);
      expect(out).not.toContain('bob:');
    }
  });

  it('plain words are cut back to the last place a frame can start and kept as written', () => {
    const text = 'we look at the plain words go on and on and on '.repeat(5);
    const out = scrubStackLikeTextOverBound(text, 50);
    expect(out).toBe('we look');
  });
});

describe('scrubStackLikeText: hostile input stays linear', () => {
  const time = (text: string): number => {
    const t0 = cpuNowMs();
    scrubStackLikeText(text);
    return cpuNowMs() - t0;
  };

  it('many heads, escapes, blanks, parens and lines', () => {
    const t0 = cpuNowMs();
    const hostile = [
      'at '.repeat(100000),
      ' at '.repeat(100000),
      `x ${'at (a/b:1:2) '.repeat(20000)}`,
      '\\n'.repeat(100000),
      '\\nat '.repeat(50000),
      '@\\n'.repeat(50000),
      `${'a\\n'.repeat(50000)}:1:2`,
      '\n'.repeat(100000),
      'at x\n'.repeat(50000),
      `${' '.repeat(200000)}at x`,
      `[p]    at ${'('.repeat(200000)}`,
      `at f (${'data: '.repeat(50000)}`,
      `${'    at f (/a.js:1:2)'.repeat(20000)}`,
      'x\tat y '.repeat(50000),
    ];
    for (const text of hostile) scrubStackLikeText(text);
    expect(cpuNowMs() - t0).toBeLessThan(5000); // CPU ms: ~0.1 s when linear, minutes when quadratic. Far under the 120 s test timeout, so the assertion fails first.
  });

  it('4x the input walks about 4x as much (not quadratic)', () => {
    const unit = '[p]    at f (/a.js:1:2) at g (/b.js:3:4) x\\n';
    for (const make of [
      (n: number) => 'at '.repeat(n),
      (n: number) => ' at '.repeat(n),
      (n: number) => '\\nat x '.repeat(n),
      (n: number) => '\\r\\nat x (/a.js:1:2)'.repeat(n),
      (n: number) => `Error: x ${' at f (/a.js:1:2)'.repeat(n)}`,
      (n: number) => 'foo\n    at f (/a.js:1:2) extra\n'.repeat(n),
      (n: number) => 'foo\nat x\n'.repeat(n),
      (n: number) => 'x@y\\n'.repeat(n),
      (n: number) => unit.repeat(n),
      (n: number) => '\n'.repeat(n),
    ]) {
      const small = searchWork(make(2000));
      const big = searchWork(make(8000));
      expect(big / Math.max(small, 1)).toBeLessThan(6);
    }
  });

  it('the over-bound cut walks about 4x as much for 4x the input (prose full of " at ", no frame closed)', () => {
    for (const make of [
      (n: number) => 'word at '.repeat(n),
      (n: number) => `Error: x\n${'a at '.repeat(n)}`,
      (n: number) => `${'q at (y '.repeat(n)}\\n`,
    ]) {
      const cut = (t: string) => scrubStackLikeTextOverBound(t, t.length);
      const small = searchWork(make(2000), cut);
      const big = searchWork(make(8000), cut);
      expect(big / Math.max(small, 1)).toBeLessThan(6);
    }
  });

  it('a text of the scrubber bound is read once', () => {
    expect(time(`x ${'at f (/a.js:1:2) '.repeat(SCRUB_INPUT_LIMIT / 40)}`)).toBeLessThan(5000);
  });
});

describe('scrubTokens: a url after a delimiter that also starts a path token (#747)', () => {
  it.each(['}', ' ', ',', ':', '/', '(', '\n', '\\n'])('sanitizes the url after %j', (c) => {
    const out = scrubTokens(`${c}x://u:pw7@h/a,b?token=s3cr3t`);
    expect(out).toBe(`${c}x://u:%3Credacted%3E@h/a,b?token=%3Credacted%3E`);
  });

  it('cuts the url out of a posix path, scrubs the path before it as a path, keeps leading digits', () => {
    const out = scrubTokens('} /Users/bob/p/1x://u:pw7@h,b?token=s3cr3t end');
    expect(out).not.toContain('bob');
    expect(out).toContain('1x://u:%3Credacted%3E@h,b?token=%3Credacted%3E end');
    expect(out.startsWith('} ')).toBe(true);
  });

  it('keeps a drive path, and a url the rules leave alone, as written or scrubbed as a path', () => {
    expect(scrubTokens('} C://Users/bob/a.js,')).not.toContain('bob');
    expect(scrubTokens('} x://h/a,b')).toBe('} x://h/a,b');
  });

  it('reads the last url inside a drive/path token, and the first when the last needs nothing', () => {
    const last = scrubTokens('}G://a/b/x://u:pw7@h,x?token=s3cr3t');
    expect(last).not.toContain('pw7');
    expect(last).not.toContain('s3cr3t');
    // the outer one has the userinfo, the inner one nothing to scrub
    const first = scrubTokens('}G://u:pw7@h/a/y://k/z,w');
    expect(first).not.toContain('pw7');
  });

  it('does not cut a file: / webpack: / data: url out of a token', () => {
    expect(scrubTokens('} /a/file://u:pw7@h')).not.toContain('pw7');
    expect(scrubTokens('} /a/webpack://u:pw7@h')).not.toContain('pw7');
    expect(scrubTokens('} data:text/plain,x://u:pw7@h/a')).toBe('} data:%3Credacted%3E');
  });

  it('a url in the query of the path before it is one url with it', () => {
    const out = scrubTokens('}/a:\\/\\/?token=s3cr3t:\\/\\/user:pw7@h');
    expect(out).not.toContain('s3cr3t');
    expect(out).not.toContain('pw7');
  });

  it('a url in the fragment of the path before it is one url with it too', () => {
    const out = scrubTokens('}/a:\\/\\/#token=s3cr3t:\\/\\/user:pw7@h');
    expect(out).not.toContain('s3cr3t');
    expect(out).not.toContain('pw7');
  });

  it('a query before the url that no rule reads as one url with it leaves the url cut out', () => {
    const out = scrubTokens('}/?1x://u:pw7@h,x?token=s3cr3t');
    expect(out).toBe('}/?1x://u:%3Credacted%3E@h,x?token=%3Credacted%3E');
  });

  it('a url after the comma of an earlier path-form url is read as its own', () => {
    const out = scrubTokens('}x://h/a,y://u:pw7@h;b?token=s3cr3t');
    expect(out).toBe('}x://h/a,y://u:%3Credacted%3E@h;b?token=%3Credacted%3E');
  });

  it('reads on after the end of a url that has a query, and past a url the rules leave alone', () => {
    expect(scrubTokens('}x://u:pw7@h/a?token=s3cr3t) /Users/bob/p.js')).not.toContain('bob');
    expect(scrubTokens('}x://h/a?q=1,/Users/bob/p.js')).not.toContain('bob');
  });

  it('keeps the userinfo of a url whose host is itself written like a url', () => {
    expect(scrubTokens('}a://user:pw7@file://')).not.toContain('pw7');
  });

  it('scrubs the path before a url the rules leave alone when another url follows in the same token', () => {
    expect(scrubTokens('}/Users/bob/a/b://k/c/d://e')).not.toContain('bob');
  });

  it('keeps what the path pass redacts after a drive-form url the url rules leave alone', () => {
    expect(scrubTokens('} C://Users/bob/a.js,/Users/alice/b.js')).toBe('} ~/a.js,~/b.js');
    expect(scrubTokens('} C://Users/bob/a.js;data:text/plain,secret')).toBe(
      '} ~/a.js;data:%3Credacted%3E',
    );
    expect(scrubTokens('}x://u:pw7@h/a,/Users/alice/b.js')).toBe(
      '}x://u:%3Credacted%3E@h/a,~/b.js',
    );
  });

  it('a url after a `,?` / `,#` / `,@` of an earlier one, and one after a multi-letter url, are read as their own', () => {
    for (const mid of ['?', '#', '@', '(', ';', '|', '[', '{'])
      expect(scrubTokens(`}x://h/a,${mid}x://u:pw7@h?token=s3cr3t`)).not.toMatch(/pw7|s3cr3t/);
    expect(scrubTokens('}http://h/a,x://u:pw7@h/b')).toBe('}http://h/a,x://u:%3Credacted%3E@h/b');
  });

  it('keeps the position after a redacted url, and reads a fragment like a query', () => {
    expect(scrubTokens('}x://u:pw7@h/a.js:1:2')).toBe('}x://u:%3Credacted%3E@h/a.js:1:2');
    expect(scrubTokens('}x://h/a#token=s3cr3t) /Users/bob/p.js')).not.toMatch(/s3cr3t|bob/);
    expect(scrubTokens('}x://h/a#f,token=s3cr3t')).toBe('}x://h/a#f,token=%3Credacted%3E');
  });

  it('a url that holds a url as a query value is written in its redacted form, encoded as often as it was redacted (a safe form, never the raw one)', () => {
    const cases: Array<[string, string]> = [
      [
        'Error: GET https://auth.ex/authorize?redirect_uri=https://app.ex/cb?code=s3cr3t failed',
        'Error: GET https://auth.ex/authorize?redirect_uri=https%3A%2F%2Fapp.ex%2Fcb%3Fcode%3D%253Credacted%253E failed',
      ],
      [
        'at https://h/a.js?next=https://u:pw7@h/x:1:2',
        'at https://h/a.js?next=https%3A%2F%2Fu%3A%253Credacted%253E%40h%2Fx:1:2',
      ],
      // the reported leaks: a url after a delimiter, with a login redirect in its query
      [
        '}x://u:pw7@h/a,b?token=s3cr3t&redirect_uri=https://app.ex/cb?code=c0de',
        '}x://u:%3Credacted%3E@h/a,b?token=%3Credacted%3E&redirect_uri=https://app.ex/cb?code=%3Credacted%3E',
      ],
      [
        '}x://h/a,b?token=s3cr3t&next=/cb?code=c0de',
        '}x://h/a,b?token=%3Credacted%3E&next=/cb?code=%3Credacted%3E',
      ],
      [
        'GET /proxy/https://api.ex/v1,v2?api_key=s3cr3t&returnTo=https://app.ex/cb?code=c0de',
        'GET /proxy/https://api.ex/v1,v2?api_key=%3Credacted%3E&returnTo=https://app.ex/cb?code=%3Credacted%3E',
      ],
      [
        '}x://u:pw7;a@h/a?r=https://k/cb?code=c0de',
        '}x://u:%3Credacted%3E@h/a?r=https://k/cb?code=%3Credacted%3E',
      ],
    ];
    for (const [input, expected] of cases) expect(scrubTokens(input)).toBe(expected);
  });

  it.each([
    '}x://h?a=1,y://k&token=s3cr3t',
    '}x://h#a=1,y://k&token=s3cr3t',
    'Es:\\/\\//http://u:pw7@filewebpack://httpa1',
    '/a:\\/\\/DATA:1:2K:\\/\\/u:pw7@://datadataLO',
    'C1://:\\/\\/v:\\/\\/_%du:pw7@',
    '/j*data://://&token=s3cr3tS:///',
    'x://L:\\/\\/x.x://C:\\u:pw7@Yn',
    '/a:\\/\\//Users/bob/p@X2|?token=s3cr3tY@',
  ])('leaks nothing of the odd mix %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/pw7|s3cr3t|bob/);
  });

  it('a hostile text of many comma / semicolon separated urls is read once (not quadratic)', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    const t = (s: string) => {
      const t0 = clock.now();
      scrubTokens(s);
      return clock.now() - t0;
    };
    // 420 KB of each shape: a few milliseconds when linear, many seconds when every url is read to the end of the text
    for (const unit of [
      ';C://h;',
      '/a/x://h/,',
      ',x://h',
      ';C://h?',
      ',x://h?a=1',
      ';C://u@h;',
      ':x://h',
      '=x://h',
      ':C://h',
    ]) {
      expect(t(unit.repeat(Math.ceil(420000 / unit.length)))).toBeLessThan(8000); // a shared CI runner under coverage is 4x slower than a laptop; quadratic is minutes
    }
  });

  it('continues after the end of the url, not inside it', () => {
    expect(scrubTokens('}x://u:pw7@h/a,;/b?t=1 ok')).toBe('}x://u:%3Credacted%3E@h/a,;/b?t=1 ok');
  });

  it('reads the text after the url again', () => {
    const out = scrubTokens('} x://u:pw7@h/a, } /Users/bob/q.js');
    expect(out).not.toContain('pw7');
    expect(out).not.toContain('bob');
  });
});

describe('scrubTokens: a url scheme run longer than 16 characters (#739)', () => {
  it.each([
    'a1111111111111111://user:pw7@h.ex/a?token=s3cr3t',
    'v1.0.0-1234567890123456://u:pw7@h.ex/x?token=s3cr3t',
    'a1111111111111111:\\/\\/user:pw7@h.ex/a?token=s3cr3t',
    'a111111111111file://user:pw7@host/x?token=s3cr3t',
    'a111111111111webpack://user:pw7@host/x?token=s3cr3t',
    `see ${'a1'.repeat(30)}://user:pw7@h.ex/a?token=s3cr3t`,
    `${'1'.repeat(30)}a://user:pw7@h.ex/a?token=s3cr3t`,
  ])('scrubs %s', (text) => {
    const out = scrubTokens(text);
    expect(out).not.toContain('pw7');
    expect(out).not.toContain('s3cr3t');
  });

  it.each([
    'c://h/a;b?token=s3cr3t',
    'x://u:pw7@h/a,b?token=s3cr3t',
    'a://(user:pw7@h.ex/a?token=s3cr3t',
    '1.-c://h/a;b?token=s3cr3t',
  ])('a url at the very start of the text is read as a url, not a drive path: %s', (text) => {
    const out = scrubTokens(text);
    expect(out).not.toContain('pw7');
    expect(out).not.toContain('s3cr3t');
  });

  it('keeps the text before the scheme and leaves a run with no letter alone', () => {
    expect(scrubTokens(`x 1.2-${'a'.repeat(20)}://h.ex/a`)).toBe(
      `x 1.2-${'a'.repeat(20)}://h.ex/a`,
    );
    expect(scrubTokens('1234567890123456789://h.ex/a')).toBe('1234567890123456789://h.ex/a');
  });

  it('a long non-letter or letter run is read once (200k characters: well under a second, not quadratic)', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    // the best of a few runs each: a shared CI runner's pause inflates one run, not all of them
    const t = (s: string, runs = 1) => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < runs; i++) {
        const t0 = clock.now();
        scrubTokens(s);
        best = Math.min(best, clock.now() - t0);
      }
      return best;
    };
    // 200k characters take about a millisecond when linear; a quadratic scan takes many seconds. An absolute limit, 1000x over the linear time, so a slow runner cannot trip it.
    for (const unit of ['1', 'a', '1a', '+', '.-', 'a1:', 'a1:/', '1://', ' a1']) {
      expect(t(unit.repeat(Math.ceil(200000 / unit.length)), 3)).toBeLessThan(1000);
    }
    expect(t(`a${'1'.repeat(200000)}://u:p@h/x`)).toBeLessThan(3000);
  });
});

describe('scrubStackLikeText: the escaped literal is decoded, scrubbed and re-encoded (review round 2)', () => {
  const J = JSON.stringify;
  // util.inspect's single-quoted form of a string
  const inspect = (s: string): string =>
    `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\v/g, '\\v').split('\u0001').join('\\x01')}'`;
  const ROOT = '/Users/alice/proj';
  const st = `Error: boom\n    at f (${ROOT}/a.js:1:2)\n    at g (${ROOT}/b.js:3:4)`;
  const scrubbedAs = (text: string, root = ROOT): string => {
    setStackAppRoot(root);
    return scrubStackLikeText(text) as string;
  };
  afterEach(() => setStackAppRoot(undefined));

  it('relativizes every frame of a JSON string, the last one included, and re-encodes it', () => {
    expect(scrubbedAs(J(st))).toBe(J('Error: boom\n    at f (./a.js:1:2)\n    at g (./b.js:3:4)'));
  });

  it('an apostrophe before the stack, in a key, or in a path no longer decides where the string ends', () => {
    const msg = J(`Error: can't open\n    at f (${ROOT}/a.js:1:2)\n    at g (${ROOT}/b.js:3:4)`);
    expect(scrubbedAs(msg)).toBe(
      J("Error: can't open\n    at f (./a.js:1:2)\n    at g (./b.js:3:4)"),
    );
    expect(scrubbedAs(J(`Error: can't open\n    at f (${ROOT}/a.js:1:2)`))).toBe(
      J("Error: can't open\n    at f (./a.js:1:2)"),
    );
    expect(scrubbedAs(J({ "it's": 1, stack: st }))).not.toContain(ROOT);
    expect(
      scrubbedAs(J(`Error: x\n    at f (${ROOT}/a.js:1:2)\n    at g (${ROOT}/it's/b.js:3:4)`)),
    ).toBe(J("Error: x\n    at f (./a.js:1:2)\n    at g (./it's/b.js:3:4)"));
  });

  it('text outside the literal is scrubbed for tokens only: a data: url is redacted, a plain url and the words stay as written', () => {
    for (const around of [
      (s: string) => `{"stack":${s},"url":"https://example.com/?a=1","src":"data:text/plain,x"}`,
      (s: string) => `[app] ERROR ${s} +3ms`,
      (s: string) => `${s},5]`,
    ]) {
      const out = scrubbedAs(around(J(st)));
      expect(out).toBe(
        around(J('Error: boom\n    at f (./a.js:1:2)\n    at g (./b.js:3:4)')).replace(
          'data:text/plain,x',
          R,
        ),
      );
    }
  });

  it('a Windows stack (doubled backslashes) matches the app root', () => {
    const win =
      'Error: x\n    at f (C:\\Users\\alice\\proj\\a.js:1:2)\n    at g (C:\\Users\\alice\\proj\\b.js:3:4)';
    expect(scrubbedAs(J(win), 'C:\\Users\\alice\\proj')).not.toContain('alice');
    expect(scrubbedAs(inspect(win), 'C:\\Users\\alice\\proj')).not.toContain('alice');
  });

  it('decodes util.inspect single-quoted literals (\\\', \\x, \\v, a raw ") and keeps them single-quoted', () => {
    const body = `Error: it's "q" \v\x01\n    at f (${ROOT}/a.js:1:2)`;
    const out = scrubbedAs(inspect(body));
    // re-encoded with the same quote; a control character comes back as its \\u escape
    expect(out).toBe(inspect(body.replace(ROOT, '.')).replace('\\v\\x01', '\\u000b\\u0001'));
  });

  it('a flattened stack after the literal is scrubbed too', () => {
    const out = scrubbedAs(`${J(st)} Error: y at h (${ROOT}/c.js:5:6) at k (${ROOT}/d.js:7:8)`);
    expect(out).not.toContain(ROOT);
  });

  it('fails closed over the whole text when the literal cannot be decoded: paths are redacted, never raw', () => {
    // an invalid escape (\q) inside a JSON string, an apostrophe-only string with no close, a close that is no position
    for (const text of [
      `"Error: x \\q\\n    at f (${ROOT}/a.js:1:2)\\n    at g (/Users/bob/x/b.js:3:4)","u":"https://e.com/"}`,
      `can't Error: x\\n    at f (${ROOT}/a.js:1:2)\\n    at g (/home/bob/x/b.js:3:4)","n":"data:text/plain,SECRETD"`,
      `'a\\n    at f (${ROOT}/a.js:1:2) b' at g (/Users/bob/x/b.js:3:4)`,
    ]) {
      const out = scrubStackLikeText(text) as string;
      expect(out).not.toContain('bob');
      expect(out).not.toContain(ROOT);
      expect(out).not.toContain('SECRETD');
    }
  });

  it('past the literal budget the rest is read for paths only (nothing leaks, the work stays linear)', () => {
    const lit = (n: number) => J(`Error: x\n    at f (/home/bob/p${n}/a.js:1:2)`);
    const many = Array.from({ length: 12 }, (_, n) => lit(n)).join(',');
    const out = scrubStackLikeText(`[${many}]`) as string;
    // the first literals are scrubbed as a plain stack is (an outside path stays), the ones past the budget by path
    expect(out).toContain('/home/bob/p0/');
    expect(out).toContain('/home/bob/p8/');
    expect(out).toContain('~/p9/a.js');
    expect(out).not.toContain('/home/bob/p11/');
    expect(out).toContain('~/p11/a.js');
    const make = (n: number) => `[${Array.from({ length: n }, (_, k) => lit(k)).join(',')}]`;
    expect(searchWork(make(8000))).toBeLessThan(searchWork(make(2000)) * 6);
    expect(searchWork(`${'"a\\n at f (/x.js:1:2)'.repeat(8000)}`)).toBeLessThan(
      searchWork('"a\\n at f (/x.js:1:2)'.repeat(2000)) * 6,
    );
  });

  it('fails closed over a Windows text with doubled backslashes, a drive path and a data: url', () => {
    const out = scrubStackLikeText(
      '"x \\q\\n    at f (C:\\\\Users\\\\bob\\\\a.js:1:2) (data:text/plain,SECRETD)"',
    ) as string;
    expect(out).not.toContain('bob');
    expect(out).not.toContain('SECRETD');
  });

  it('the fail-closed pass applies the app root to a path outside any home', () => {
    const out = scrubbedAs(
      '"x \\q\\n    at f (/srv/app/a.js:1:2) /srv/app/lib/b.js:3:4"',
      '/srv/app',
    );
    expect(out).toBe('"x \\q\\n    at f (./a.js:1:2) ./lib/b.js:3:4"');
  });

  it('an apostrophe in a message and a later quote after a frame path keep the one valid literal as written', () => {
    expect(scrubbedAs(`${J(`it's\n    at f (${ROOT}/a.js?x='y:1:2)`)},"p":"${ROOT}/z"`)).toBe(
      `${J("it's\n    at f (./a.js?x='y:1:2)")},"p":"./z"`,
    );
  });

  it('fail closed reads a doubled backslash and an escaped slash as the path they stand for', () => {
    const win = scrubbedAs(
      '\'{"stack":"Error: x\\n    at f (C:\\\\srv\\\\app\\\\src\\\\a.js:1:2)\\n    at h (C:\\\\sr\'',
      'C:\\srv\\app',
    );
    expect(win).not.toContain('srv');
    const url = scrubStackLikeText(
      '{"stack":"Error: x\\n    at g (https:\\/\\/u:pw@x.com\\/b.js?token=SEC:3:4)\\n    at h (<anonymous>)"}',
    ) as string;
    expect(url).not.toContain('pw@');
    expect(url).not.toContain('SEC');
  });

  it('two candidate strings (an apostrophe before the stack, another after a position later) are ambiguous: fail closed', () => {
    const text = J({
      stack: `Error: it's bad\n    at f (/srv/app/a.js:1:2)\n    at g (/srv/app/z.js:1:1)`,
      n: "see /b.js:5:6'",
    });
    expect(scrubbedAs(text, '/srv/app')).not.toContain('/srv/app');
  });

  it('a literal with nothing to scrub is left byte-identical, its escapes included', () => {
    expect(
      scrubStackLikeText('{"stack":"Error: caf\\u00e9 \\/x\\n    at f (https://x.com/a.js:1:2)"}'),
    ).toBeUndefined();
  });

  it('text before the literal is read for a flattened stack, as the text after it is', () => {
    const flat = `at f (${SECRET_URL}:1:2) at g (${SECRET_URL}:3:4) at h (${SECRET_URL}:5:6)`;
    leaks(scrubbedAs(`[warn] ${flat} ${J(st)}`));
    expect(scrubbedAs(`[warn] ${flat} ${J(st)}`)).toContain(
      J('Error: boom\n    at f (./a.js:1:2)\n    at g (./b.js:3:4)'),
    );
  });

  it('fail closed decodes every JSON escape (a tab-indented stack, \\u002f), so the stack is read as lines', () => {
    const out = scrubStackLikeText(
      J(`Error\n\tat f (${SECRET_URL}:1:2)\n\tat g (/Users/bob/app/x.js:1:2) {\n  code: 1\n}`),
    ) as string;
    leaks(out);
    const hex = scrubStackLikeText(
      `"Error\\n    at f (https:\\u002f\\u002fuser:pw123@h.example/a.js?token=QSECRET:1:2) {"`,
    ) as string;
    leaks(hex);
  });

  it('ordinary JSON with a time before an escaped break is left as written (no frame, no rewrite)', () => {
    for (const text of [
      '{"msg":"Saved at 10:30:45\\nPath: C:\\\\Users\\\\bob\\\\doc.txt"}',
      '{"msg":"Saved 10:30:45\\nok","file":"/Users/bob/notes.txt"}',
      '{"msg":"at 10:30:45\\nok","url":"https:\\/\\/x.com\\/a"}',
    ]) {
      expect(scrubStackLikeText(text)).toBeUndefined();
    }
  });

  it('every un-decoded region gets the full token scrub: past the budget, before the first literal, after the last', () => {
    const lit = (n: number) =>
      J(`Error: x\n    at f (https://user:pw${n}@h.example/a.js?token=SEC${n}:1:2)`);
    const out = scrubStackLikeText(
      `[${Array.from({ length: 12 }, (_, n) => lit(n)).join(',')}]`,
    ) as string;
    expect(out).not.toMatch(/pw\d|SEC\d/);
    const before = scrubStackLikeText(`[warn] at f (${SECRET_URL}:1:2) ${J(st)}`) as string;
    leaks(before);
    const after = scrubStackLikeText(
      `${J(st)},"u":"https://user:pw9@h.example/?token=SEC9"`,
    ) as string;
    expect(after).not.toMatch(/pw9|SEC9/);
  });

  it('only a frame with a location makes the fail-closed pass rewrite a text; "at <word>" does not', () => {
    expect(scrubStackLikeText('{"msg":"ok\\nat 5pm","err":"say \\"hi\\""}')).toBeUndefined();
    expect(
      scrubStackLikeText('{"msg":"ok\\nat 10:30:45 sharp","err":"say \\"hi\\""}'),
    ).toBeUndefined();
    expect(scrubStackLikeText('{"msg":"ok\\nat noon","err":"say \\"hi\\""}')).toBeUndefined();
    const out = scrubbedAs(
      '{"msg":"ok\\nat f (/Users/alice/proj/a.js:1:2) x","err":"say \\"hi\\""}',
    );
    expect(out).toContain('./a.js:1:2');
  });

  it('the frame gate is linear: blank escaped lines before a long frame-like line', () => {
    const hostile = `x:1:2${'\\n'.repeat(60000)}at a${'b'.repeat(120000)}`;
    expect(scrubStackLikeText(hostile)).toBeUndefined();
  }, 2000);

  it('a frame without a column, or with <anonymous>, still makes the fail-closed pass redact a home path', () => {
    expect(
      scrubStackLikeText(
        'say "hi\\n    at f (/Users/alice/proj/a.js:5)\\n    at g (/Users/alice/proj/b.js:6)',
      ),
    ).not.toContain('alice');
    expect(
      scrubStackLikeText(
        'q "x:1:2\\n    at Array.map (<anonymous>)\\n see /Users/alice/proj/secret',
      ),
    ).not.toContain('alice');
  });

  it('a token behind an escaped break or tab, or written with escaped slashes, is scrubbed in the regions outside the literal', () => {
    for (const rest of [
      '"m":"see\\nhttps://u:pw2@h.ex/?token=S2"',
      '"m":"cwd\\n/Users/alice/x"',
      '"m":"cwd\\t/Users/alice/x"',
      '"u":"https:\\/\\/u:pw3@h.ex\\/?token=S3"',
      'cwd:/Users/alice/x',
      '"p":"\\/Users\\/alice\\/secret.txt"',
      '"u":"<https://user:pw1@h.ex/?token=S1>"',
      '"u":"|https://user:pw2@h.ex/x"',
      '"m":"\\u001b[31mhttps://user:pw3@h.ex/x\\u001b[39m"',
      '"m":"</Users/alice/x>"',
      '"m":"!/Users/alice/x"',
      'f@/Users/alice/x',
      '"m":"cwd\\r/Users/alice/x"',
    ]) {
      for (const text of [`${J(st)},${rest}`, `{${rest},"s":${J(st)}}`]) {
        expect(scrubbedAs(text)).not.toMatch(/alice|pw\d|S\d/);
      }
    }
  });

  it('a bare frame path (no paren) in the fail-closed route still redacts the home path', () => {
    expect(scrubStackLikeText('say "hi\\n    at /Users/alice/proj/a.js\\n see x')).not.toContain(
      'alice',
    );
  });

  it('a token the rules leave alone stays as written, JSON escapes included; a Windows root matches through doubled backslashes', () => {
    const same = `${J(st)},"q":"D:\\\\data\\\\x.txt","u":"https:\\/\\/h.ex\\/a"`;
    expect(scrubbedAs(same).endsWith(',"q":"D:\\\\data\\\\x.txt","u":"https:\\/\\/h.ex\\/a"')).toBe(
      true,
    );
    const win = scrubbedAs(`${J(st)},"q":"D:\\\\srv\\\\app\\\\cfg\\\\k.js"`, 'D:\\srv\\app');
    expect(win).not.toContain('srv');
  });

  it('the url pattern is linear on a long run of scheme characters (hex or base64 blobs around a stack)', () => {
    const blob = 'a1'.repeat(100000);
    const text = `{"blob":"${blob}","s":${J(st)}}`;
    expect(scrubStackLikeText(text) ?? text).toContain(blob);
    const after = `${J(st)},"blob":"${blob}"`;
    expect(scrubStackLikeText(after) ?? after).toContain(blob);
    // a scheme longer than the read window is still scrubbed from its last characters
    expect(scrubStackLikeText(`${J(st)},"u":"${'x'.repeat(40)}://user:pw7@h.ex/a"`)).not.toContain(
      'pw7',
    );
  }, 2000);
});

describe('scrubTokens: a closing bracket in a url userinfo (#756)', () => {
  it.each([
    [
      'x://u:p(w7)@h/a?r=/cb?code=c0de',
      'x://u:%3Credacted%3E@h/a?r=%2Fcb%3Fcode%3D%253Credacted%253E',
    ],
    ['(x://u:p)w7@h/a?code=c0de)', '(x://u:%3Credacted%3E@h/a?code=%3Credacted%3E)'],
  ])('redacts the password and the query of %s', (text, expected) => {
    const out = scrubTokens(text);
    expect(out).not.toMatch(/w7|c0de/);
    expect(out).toBe(expected);
  });

  it.each([
    'u:p)w7',
    'u:p]w7',
    'u:p}w7',
  ])('redacts the query of a file: url whose userinfo is %s', (userinfo) => {
    const out = scrubTokens(`file://${userinfo}@h/a?token=s3cr3t`);
    expect(out).not.toContain('s3cr3t');
  });

  it('still ends the url at the `)` that closes a frame (no `@` follows in the token)', () => {
    expect(scrubTokens('at f (https://h/a.js:1:2) x@y')).toBe('at f (https://h/a.js:1:2) x@y');
    expect(scrubTokens('at f (https://h/a.js:1:2)')).toBe('at f (https://h/a.js:1:2)');
    expect(scrubTokens('(https://u:pw7@h/a.js:1:2)')).not.toContain('pw7');
  });

  it('the userinfo ends at the last `@` before the path, a `?` or `#` ends it earlier', () => {
    expect(scrubTokens('x://a@b)c@h/a?token=s3cr3t')).toBe(
      'x://%3Credacted%3E@h/a?token=%3Credacted%3E',
    );
    expect(scrubTokens('x://a@b)c@h/a?token=s3cr3t&r=x://u:p)w7@k/')).not.toMatch(/s3cr3t|w7|b\)c/);
    expect(scrubTokens('(file://h?token=s3cr3t)@b')).toBe('(h?token=%3Credacted%3E)@b');
    expect(scrubTokens('(file://h#token=s3cr3t)@b')).toBe('(h#token=%3Credacted%3E)@b');
    // a blank ends the userinfo: the `@` of the next word is not its
    expect(scrubTokens('at f (x://h:1:2) a@b')).toBe('at f (x://h:1:2) a@b');
    // (what follows the blank is plain text, not the url: unchanged; a userinfo that crossed the blank would read it as the url's)
    expect(scrubTokens('file://h) a@b/c?token=s3cr3t)')).toBe('h) a@b/c?token=s3cr3t)');
    expect(scrubTokens('(x://h?token=s3cr3t)@b')).toBe('(x://h?token=%3Credacted%3E)@b');
    expect(scrubTokens('(x://h#token=s3cr3t)@b')).toBe('(x://h#token=%3Credacted%3E)@b');
  });

  it.each([
    ['[', ']'],
    ['{', '}'],
    ['(', ')'],
  ])('a url in %s…%s ends at the closing bracket of its query', (open, close) => {
    expect(scrubTokens(`${open}x://h/a?token=s3cr3t${close}@b`)).toBe(
      `${open}x://h/a?token=%3Credacted%3E${close}@b`,
    );
  });

  it('a `<` or `>` ends the userinfo scan', () => {
    expect(scrubTokens('<https://h>a@b')).toBe('<https://h>a@b');
    expect(scrubTokens('(x://h>a@b')).toBe('(x://h>a@b');
  });

  it.each([
    ['"x://h:1:2","u:p@h"', '"x://h:1:2","u:p@h"'],
    ['"x://h",a@b', '"x://h",a@b'],
    ["'x://h',a@b", "'x://h',a@b"],
    ['`x://h`,a@b', '`x://h`,a@b'],
    ['x://h<a@b', 'x://h<a@b'],
  ])('a quote, a backtick or a `<` ends the userinfo scan: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it.each(['<', '>', '`', '"', "'", ' ', '\t', '\n'])('a %j ends the query of a url', (c) => {
    expect(scrubTokens(`x://h/a?token=s3cr3t${c}b`)).toBe(`x://h/a?token=%3Credacted%3E${c}b`);
  });

  it('a url after a blank in the query of the url before it is read on its own', () => {
    const out = scrubTokens('x://h/a?token=s3cr3t x://u:pw7@k/a');
    expect(out).toBe('x://h/a?token=%3Credacted%3E x://u:%3Credacted%3E@k/a');
  });

  it('a single `/` in a query does not start a nested userinfo', () => {
    expect(scrubTokens('(x://h/a?token=s3cr3t/p)@b')).toBe('(x://h/a?token=%3Credacted%3E)@b');
  });

  it('a url with no path, closed by a bracket, then a `@` in the same token reads the bracket as userinfo (over-redaction, never a leak)', () => {
    expect(scrubTokens('(https://a.com),joe@b.com')).toBe('(https://%3Credacted%3E@b.com');
  });

  it('a `@` after the first `/` is not the userinfo', () => {
    expect(scrubTokens('(https://h/a)@b')).toBe('(https://h/a)@b');
    expect(scrubTokens('at f (https://h/a.js:1:2)@')).toBe('at f (https://h/a.js:1:2)@');
  });

  it('reads a text of many unclosed `://` and brackets once (200k characters)', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    const t = (s: string) => {
      const t0 = clock.now();
      scrubTokens(s);
      return clock.now() - t0;
    };
    for (const unit of [
      'x://)',
      'x://a)',
      'x://a)@',
      'x://)@/',
      'x://a]}@x',
      ')',
      'x://' + ')'.repeat(50),
      '//a)',
      '?//a//b)@',
      'x://a//b//',
      'x://a?//',
      '//',
      '//a@)',
    ]) {
      expect(t(unit.repeat(Math.ceil(200000 / unit.length)))).toBeLessThan(8000);
    }
    expect(t(`x://${')'.repeat(200000)}`)).toBeLessThan(8000);
    expect(t(`x://${')'.repeat(200000)}@h/a?token=s3cr3t`)).toBeLessThan(8000);
    expect(t(`x://h/a?${'//a'.repeat(70000)}`)).toBeLessThan(8000);
    expect(t(`file://h/a?${'//a)'.repeat(50000)}`)).toBeLessThan(8000);
    expect(t(`x://h/a?${'a'.repeat(200000)}`)).toBeLessThan(8000);
  });
});

describe('scrubTokens: the url forms of #759 stay linear', () => {
  // #788: machine-relative, not a wall-clock bound. A fixed "under 3 s" failed on a busy 4-vCPU runner (3.5-4.1 s for a shape that takes
  // 0.14 s idle) while proving nothing about shape. Linear work makes GROWTH times the input take ~GROWTH times the time and quadratic
  // work ~GROWTH^2, so the assertion is on that RATIO (a load that slows both sizes cancels out). Contention only ever ADDS time, so the
  // fastest of several interleaved runs is the least-disturbed measurement of each size.
  // GROWTH is 16, not 4: on the Node 24 CI lane a linear shape read 8.5 against a limit of 8 (4x input: linear 4, quadratic 16), i.e. the
  // runner inflated a linear ratio about 2x (a large input falls out of a cache that a small one sits in; the protocol guard measured
  // the same, see linear-time.test-helper.ts, and settled on the same 16x). At 16x the outcomes are 16 and 256 (measured linear shapes
  // read up to ~20 here), and the bound sits at their geometric midpoint (sqrt(16 * 256) = 64): ~3x room for runner inflation on the
  // linear side and ~4x for dilution on the quadratic side. A shape that reads over the bound is measured again (up to MAX_ATTEMPTS):
  // noise only adds time, whereas a quadratic shape reads ~256 every time, so a retry cannot launder a real regression.
  // The 1 ms floor below means a shape whose small run is under 1 ms (a few of the very fast ones) is checked as "the large run stays
  // under 64 ms of CPU" instead: it cannot fail linear code, and a real quadratic costs far more than that at 160k characters.
  const GROWTH = 16;
  const MAX_RATIO = 64;
  const MAX_ATTEMPTS = 3;
  const RUNS = 2;
  // RUNS is 2, not 4 (#814): half the work, because wall time on the contended Node 24 lane has been 20-45x a laptop's (106 s and 198 s against 4.7 s).
  // N stays 10k: a smaller input pushes more shapes under the 1 ms floor and thins the margin for a partly quadratic regression.
  const N = 10000;
  const now = defaultCpuClock; // this thread's CPU time (microseconds): neither a busy machine nor sibling test threads inflate it
  /** The ratio of the fastest of RUNS times of `scrubTokens(build(n))` at GROWTH * n and at n, runs interleaved so a load spike hits both sizes alike. */
  const measureRatio = (build: (n: number) => string, n: number) => {
    const small = build(n);
    const large = build(n * GROWTH);
    const time = (s: string) => {
      const t0 = now();
      scrubTokens(s);
      return now() - t0;
    };
    time(small); // warm up (JIT, regex compilation)
    let fastSmall = Number.POSITIVE_INFINITY;
    let fastLarge = Number.POSITIVE_INFINITY;
    for (let i = 0; i < RUNS; i++) {
      fastSmall = Math.min(fastSmall, time(small));
      fastLarge = Math.min(fastLarge, time(large));
    }
    // a floor: a sub-millisecond small run (the floor is 1 ms in microseconds) is timer noise, not a measurement
    return fastLarge / Math.max(fastSmall, 1000);
  };
  /** The lowest ratio of up to MAX_ATTEMPTS measurements, stopping at the first one under the bound. */
  const ratioOf = (build: (n: number) => string, n: number) => {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && best >= MAX_RATIO; attempt++) {
      best = Math.min(best, measureRatio(build, n));
    }
    return best;
  };
  const repeated = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length));

  it('reads each shape once: 16x the input costs about 16x the time, not 256x', () => {
    for (const unit of [
      'x://[',
      'x://[::1]',
      'x://u@[::1]/a?',
      ',x://',
      '?a=1,x://u@',
      '?a=1;x://a?b=2&',
      'x://x://',
      'x://,a@',
      'x://,a@data:t,',
      '&x://a?',
      '(x://a?',
      'x://h/a?q=1,data:t,b ',
      'x://h?/Users/bob@',
      'x://h?,/Users/bob@',
      'file://u:p@',
      'webpack://u:p@h ',
      'C://,a@/Users/bob/',
      'x://a@',
      'ex://',
      'x://a@x://',
      'x://h/a?p=//',
      'x://h/a?r=/Users/bob&',
      'x:///home/bob//',
      '/x/data:t,b ',
      '/x/file://a,b@',
      '/x/file://a,b,c(d',
      '/x/data:',
      ':///x@:///x@',
    ]) {
      expect(ratioOf(repeated(unit), N), JSON.stringify(unit)).toBeLessThan(MAX_RATIO);
    }
    expect(ratioOf((n) => `x://${'['.repeat(n)}`, N)).toBeLessThan(MAX_RATIO);
    expect(ratioOf((n) => `x://h/a?${',x://'.repeat(n / 5)}`, N)).toBeLessThan(MAX_RATIO);
    expect(ratioOf((n) => `x://h/a?a=${'a'.repeat(n)};x://`, N)).toBeLessThan(MAX_RATIO);
  }, 180_000);
});

describe('scrubTokens: a rewritten url, a url after a comma, and the odd url forms (#759)', () => {
  it.each([
    [
      '&token=}C://,a@data:text/javascript,s3cr3t-',
      '&token=}C://%3Credacted%3E@data:%3Credacted%3E',
    ],
    ['id=x://,a@/Users/bob/app/\\/)', 'id=x://%3Credacted%3E@~/app//)'],
    ['x://h/a?q=1,data:text/plain,b0dy ok', 'x://h/a?q=1,data:%3Credacted%3E ok'],
    ['x://u:pw7@h&u=data:text/plain,b0dy ok', 'x://u:%3Credacted%3E@h&u=data:%3Credacted%3E ok'],
    ['x://h/a,/Users/bob/x ok', 'x://h/a,~/x ok'],
  ])('a data: body or a home path inside a url is redacted: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a data: body is gone before the text is cut into urls (a body holding a url, a `,` and an `@`)', () => {
    expect(scrubTokens('x://h/a data:text/plain,b0dy-x://u:pw7@h/q?t=1 ok')).toBe(
      'x://h/a data:%3Credacted%3E ok',
    );
  });

  it.each([
    [
      'https://a.com/p?id=1,https://u:pw7@b.com/x',
      'https://a.com/p?id=1,https://u:%3Credacted%3E@b.com/x',
    ],
    ['https://h/p?a=1#frag,x://u:pw7@k/', 'https://h/p?a=1#frag,x://u:%3Credacted%3E@k/'],
    ['https://h/p?a=1;https://b/x?code=c0de', 'https://h/p?a=1;https://b/x?code=%3Credacted%3E'],
    ['https://h/p?a=1&https://b/x?code=c0de', 'https://h/p?a=1&https://b/x?code=%3Credacted%3E'],
    [
      'https://h/p?a=1,x://u:pw7@k/;y://v:pw8@j/',
      'https://h/p?a=1,x://u:%3Credacted%3E@k/;y://v:%3Credacted%3E@j/',
    ],
  ])('a url after a separator in the query or fragment of another is a url of its own: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a url after a `(` in the query of another has its secret redacted too', () => {
    expect(scrubTokens('https://h/p?a=1(https://b/x?code=c0de&u=x://u:pw7@k/')).not.toMatch(
      /c0de|pw7/,
    );
    expect(scrubTokens('https://h/p?a=1(https://b/x?code=c0de&u=x://u:pw7@k/')).toContain('a=1');
  });

  it('keeps a nested file: url as written apart from its userinfo, and the text before the first nested url', () => {
    expect(scrubTokens('https://h/p?a=1,file://u:pw7@h/a')).toBe(
      'https://h/p?a=1,file://u:%3Credacted%3E@h/a',
    );
  });

  it.each([
    ['file://u:pw7@h/a', 'u:%3Credacted%3E@h/a'],
    ['webpack://u:pw7@h/a', 'u:%3Credacted%3E@h/a'],
    ['(file://u:pw7@h/a:1:2)', '(u:%3Credacted%3E@h/a:1:2)'],
  ])('the password of a file: / webpack: url is redacted: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a url that starts right after the `://` of another is a url of its own', () => {
    expect(scrubTokens('ex://x://u:pw7@h/a?token=s3cr3t')).toBe(
      'ex://x://u:%3Credacted%3E@h/a?token=%3Credacted%3E',
    );
    expect(scrubTokens('}C://x://u:pw7@h/a')).not.toContain('pw7');
  });

  it.each([
    ['x://u:pw7@[::1]/a?code=c0de', 'x://u:%3Credacted%3E@[::1]/a?code=%3Credacted%3E'],
    ['x://[::1]:80/a?code=c0de', 'x://[::1]:80/a?code=%3Credacted%3E'],
    ['x://[fe80::1%25eth0]/a?token=s3cr3t', 'x://[fe80::1%25eth0]/a?token=%3Credacted%3E'],
    [
      'https://h/p?r=x://u:pw7@[::1]/a?code=c0de',
      'https://h/p?r=x%3A%2F%2Fu%3A%253Credacted%253E%40%5B%3A%3A1%5D%2Fa%3Fcode%3D%253Credacted%253E',
    ],
  ])('a bracketed host does not end the url: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a home path right after the empty authority of a url is redacted (the slashes of `://` are no path)', () => {
    expect(scrubTokens('x:///Users/bob/a.js ok')).toBe('x://~/a.js ok');
  });

  it.each([
    ['file://[::1]/a?token=s3cr3t', '[::1]/a?token=%3Credacted%3E'],
    ['webpack://u:p@[::1]/a?token=s3cr3t', 'u:%3Credacted%3E@[::1]/a?token=%3Credacted%3E'],
    ['a=file://[::1]/a?token=s3cr3t', 'a=[::1]/a?token=%3Credacted%3E'],
  ])('a bracketed host does not end a file: / webpack: url either: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('the closing bracket of a frame is not the end of a bracketed host', () => {
    expect(scrubTokens('[x://[::1])]/a?token=s3cr3t')).toBe('[x://[::1])]/a?token=s3cr3t');
  });

  it('a url after a `(` is read, even after a nested file: / webpack: url', () => {
    const out = scrubTokens('https://h/a?r=1&webpack://h/a(x://u:pw7@k/a?code=c0de');
    expect(out).not.toMatch(/pw7|c0de/);
  });

  it('a frame with a bracketed host is unchanged', () => {
    expect(scrubTokens('at f (https://[::1]:3000/a.js:1:2)')).toBe(
      'at f (https://[::1]:3000/a.js:1:2)',
    );
    expect(scrubTokens('at f (https://h/a.js:1:2) [x]')).toBe('at f (https://h/a.js:1:2) [x]');
  });
});

describe('scrubTokens: the nested-url rules leave a namespace alone, and read what a body or a glue hides (#759 review)', () => {
  it.each([
    ['Module build failed webpack://ns@1.0.0/src/a.js', 'Module build failed ns@1.0.0/src/a.js'],
    ['    at f (webpack://@scope/app/a.js:1:2)', '    at f (@scope/app/a.js:1:2)'],
  ])('keeps the namespace of %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a file: url with a user name and no password loses the scheme only', () => {
    expect(scrubTokens(' file://u@h/a')).toBe(' u@h/a');
  });

  it.each([
    ['data:a,x://u:p)w7@h/a?code=c0de', 'data:%3Credacted%3E'],
    [
      '"x://h/a?q=1,data:text/plain,b0dy]x://u:p)w7@h/a?r=/cb?code=c0de',
      '"x://h/a?q=1,data:%3Credacted%3E',
    ],
  ])('a data: body that holds a url with `)` in its userinfo is redacted whole: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a data: body is redacted before the urls are cut (a body holding a url after a url)', () => {
    const out = scrubTokens('"https://h/a?u=https://u:pw7@b/x|x://,a@data:text/javascript,b0dy-');
    expect(out).not.toMatch(/b0dy|pw7/);
  });

  it.each([
    'https://h/p?i=1;webpack://h/a\\nx://h/a?code=c0de',
    'https://h/p?i=1;webpack://h/a|x://h/a?code=c0de',
    'https://h/p?i=1;webpack://h/a@x://h/a?code=c0de',
    'https://h/b?a=1;1x://u:pw7@h/?code=c0de',
    'https://h/b?a=1&x://h,-x://h/?code=c0de',
    'x://h/a?x://h/a?code=c0de',
    '=x://-x://u:pw7@h',
    'https://h/p?a=1,x://h/?code=c0de;y://h/?token=s3cr3t',
  ])('a url written inside another, whatever precedes it, is sanitized: %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/c0de|pw7|s3cr3t/);
  });

  it('keeps the separator and the leading digits of a nested scheme as written', () => {
    expect(scrubTokens('https://h/p?a=1;1x://h/?code=c0de')).toBe(
      'https://h/p?a=1;1x://h/?code=%3Credacted%3E',
    );
  });
});

describe('scrubTokens: review round 2 of #759', () => {
  it.each([
    'https://a.com/p?id=1,https://h/a?p=/Users/bob/b',
    'x://h/a?r=x://h/b?p=/Users/bob/b',
    'ex://x://h/a?x=/home/bob/x',
    'https://h/a?r=x:///home/bob/x',
    'http://[::1]/a?r=/Users/bob/x',
    'https://h/a?p=/x&q=/Users/bob/b',
    'file:///?token=//[::1]&/Users/bob/x',
    'x://h/a#p=/Users/bob/b',
    'https://a.com/p?id=1,https://h/a?/Users/bob/b',
    'https://a.com/p?id=1,https://h/a#/Users/bob/b',
    'https://a.com/p?id=1,https://h/a&/Users/bob/b',
    'https://a.com/p?id=1,https://h/a=/Users/bob/b',
  ])('a home path after a delimiter in a url is redacted: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bob');
  });

  it('a home path inside a url keeps what surrounds it', () => {
    expect(scrubTokens('https://h/a?p=/x&q=/Users/bob/b')).toBe('https://h/a?p=/x&q=~/b');
    expect(scrubTokens('x://h?p=/Users/bob@h2/x')).toBe('x://h?p=~@h2/x');
    expect(scrubTokens('x://h/a?p=/x,/Users/bob/a')).toBe('x://h/a?p=/x,~/a');
  });

  it.each([
    'https://h/a?r=x://a@x://u:PWX@h/a',
    'https://h/a?r=x://u:p@webpack://u:PWX@h/a',
    'https://h/a?r=x://h@file://u:PWX@h/a',
    'ex://webpack://u:PWX@h/a',
    'ex://file://u:PWX@h/a',
    'https://h/a?r=1,FILE://u:PWX@h/a',
    'https://h/a?r=ex://1x://u:PWX@h',
    'https://h/a?r=ex://a1://u:PWX@h',
  ])('a password after the userinfo of a url, or after an odd scheme, is redacted: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('PWX');
  });

  it('an upper-case data: url and scheme are read', () => {
    expect(scrubTokens('https://h/a&u=Data:text/plain,b0dy')).not.toContain('b0dy');
    expect(scrubTokens('HTTPS:///home/bob/x')).not.toContain('bob');
    expect(scrubTokens('git+file:///home/bob/x')).toBe('git+file://~/x');
  });

  it('a data: body ends at a `)` that is no part of a userinfo, and `data:` after a word character is none', () => {
    expect(scrubTokens('at f (data:text/javascript,x:1:2) next')).toBe(
      'at f (data:%3Credacted%3E) next',
    );
    expect(scrubTokens('foo-data:text/plain,abc')).toBe('foo-data:text/plain,abc');
  });

  it('a bracketed host ends at the first `?` or `#`', () => {
    expect(scrubTokens('x://[::1?token=s3cr3t]/a')).not.toContain('s3cr3t');
    expect(scrubTokens('x://[::1?token=s3cr3t]/a')).toContain(']/a');
  });
});

describe('scrubTokens: review round 3 of #759', () => {
  it.each([
    'https://h/a?r=x:///u:p}w7@k/x&token=s3cr3t',
    'see https://h/a?r=x:///u:p)w7@k&token=s3cr3t ok',
    'https://h/a?r=x:///a]@/x&code=c0de',
    ' https://h/a///u:p]w7@k?token=s3cr3t',
  ])('a run of slashes does not hide the userinfo behind it: %s', (text) => {
    // (the query secrets: with no authority between the slashes, the `u:p)w7@k` is a path segment, not a userinfo)
    expect(scrubTokens(text)).not.toMatch(/s3cr3t|c0de/);
  });

  it('a bracketed host that never closes is no host', () => {
    expect(scrubTokens('x://[a)/b?code=c0de')).toBe('x://[a)/b?code=c0de');
  });

  it('an escaped newline, in any case, is a delimiter, and so is one before a data: url', () => {
    expect(scrubTokens('C:\\ndata:text/plain,b0dy')).not.toContain('b0dy');
    expect(scrubTokens('x://h/a?r=\\N/Users/bob/x')).not.toContain('bob');
  });

  it('reads an upper-case scheme and a longer run of slashes in front of a home path', () => {
    expect(scrubTokens('HTTPS://x:///Users/bob/a')).toBe('HTTPS://~/a');
    expect(scrubTokens('x://h/a?r=//Users/bob/x')).not.toContain('bob');
  });
});

describe('scrubTokens: a url after a path, a drive-read url, the extra slashes, a bracketed host (#755)', () => {
  it.each([
    ['/x/file:///a/b,c?token=s3cr3t', '/x//a/b,c?token=%3Credacted%3E'],
    ['/x/webpack://app/./a,b.js?token=s3cr3t', '/x/app/./a,b.js?token=%3Credacted%3E'],
    ['/x/file://u:pw7@h/a', '/x/u:%3Credacted%3E@h/a'],
    ['/x ;file://h/a;b?code=c0de#f', '/x ;h/a;b?code=%3Credacted%3E#f'],
  ])('a file: / webpack: url after a path keeps its scheme and loses its secrets: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a file: url without a secret is left as it was, after a path too', () => {
    expect(scrubTokens('/x/file:///a/b,c?v=2')).toBe('/x//a/b,c?v=2');
    expect(scrubTokens('/x/file://h/a?v=2&w=3')).toBe('/x/h/a?v=2&w=3');
  });

  it('a file: url inside the query of another has its query and its userinfo read', () => {
    expect(scrubTokens('/x/file://h/a?r=1,x://u:pw7@k/b?code=c0de')).not.toMatch(/pw7|c0de/);
  });

  it.each([
    [' x://h/a&webpack://u:pw7@h/a', ' x://h/a&u:%3Credacted%3E@h/a'],
    [
      'C://h/a&file://u:pw7@h/a?code=c0de',
      'C://h/a&file://u:%3Credacted%3E@h/a?code=%3Credacted%3E',
    ],
  ])('a file: / webpack: url after the `&` of a drive-read url is read: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it.each([
    ' x://a@x://[::1]/a?code=c0de',
    ' x://h/a@x://[::1]/a?code=c0de',
    ' x://h/a@x://u:p)w7@h/a?code=c0de',
    ' x://h/a@x://u:p]w7@h/a?code=c0de',
    ' x://h/a@x://u:p}w7@h/a?code=c0de',
    '(x://h/a@x://u:p)w7@h/a?code=c0de)',
  ])('a closing bracket inside the authority of a url written inside a path does not end the url: %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/w7|c0de/);
  });

  it('a closing bracket that is no part of an authority ends the url, as a frame does', () => {
    expect(scrubTokens('at f (x://h/a@x://k/b.js:1:2) ok')).toBe(
      'at f (x://h/a@x://k/b.js:1:2) ok',
    );
    expect(scrubTokens(' x://h/a) y://u:pw7@h/q')).toBe(' x://h/a) y://u:%3Credacted%3E@h/q');
  });

  it('a bracketed host alone, after the `//` of a url inside a url, does not end it (the url tail)', () => {
    expect(scrubTokens('https://h/p?r=x://[::1]/a?code=c0de')).not.toContain('c0de');
    expect(scrubTokens('https://h/p?r=x://[::1]/a?code=c0de&token=s3cr3t')).not.toMatch(
      /c0de|s3cr3t/,
    );
    expect(scrubTokens('https://h/p?r=x://[fe80::1%25eth0]:80/a?token=s3cr3t&u=1')).not.toContain(
      's3cr3t',
    );
  });

  it.each([
    ['http:///u:pw7@h/', 'http://u:%3Credacted%3E@h/'],
    ['https://///u:pw7@h/a?token=s3cr3t', 'https://u:%3Credacted%3E@h/a?token=%3Credacted%3E'],
    ['ws:\\/\\/\\/u:pw7@h/a', 'ws://u:%3Credacted%3E@h/a'],
    ['HTTP:///u:pw7@h/', 'HTTP://u:%3Credacted%3E@h/'],
    ['x:///u:pw7@h/', 'x://u:%3Credacted%3E@h/'],
  ])('the userinfo behind the extra slashes of a url is read: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('extra slashes with no userinfo after them are left as they were, a path with its slashes too', () => {
    expect(scrubTokens('https:///h/a?v=2')).toBe('https:///h/a?v=2');
    expect(scrubTokens('x:///Users/bob@h/a')).not.toContain('bob');
    expect(scrubTokens('file:///a/b?v=2')).toBe('/a/b?v=2');
    expect(scrubTokens('https:///[::1]/a?code=c0de')).toBe('https:///[::1]/a?code=%3Credacted%3E');
  });

  it('the password of a url with extra slashes written inside a url is redacted', () => {
    expect(scrubTokens('https://h/p?a=1,http:///u:pw7@k/b')).not.toContain('pw7');
    expect(scrubTokens('x://h/a?r=1&y:////u:pw7@k/')).not.toContain('pw7');
    expect(scrubTokens('https://h/a?r=x:////u:p)w7@k/x&token=s3cr3t')).not.toMatch(/w7|s3cr3t/);
  });

  it.each([
    [String.raw`x://h/?r=y://u@[x]C:\Users\bob\a.js`],
    [String.raw`x://h/?r=x://u@[aC:\Users\bob\a.js]`],
    [String.raw`https://h/?r=zC:\\Users\\bob\\a.js`],
  ])('a Windows home path inside a url is redacted whatever stands before the drive: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bob');
  });

  it('a drive path in a url keeps what surrounds it', () => {
    expect(scrubTokens(String.raw`https://h/a?p=C:\Users\bob\a.js&q=1`)).toBe(
      String.raw`https://h/a?p=~\a.js&q=1`,
    );
  });
});

describe('scrubTokens: what the file: / webpack: pre-pass alone reads (#755)', () => {
  it.each([
    ['/x/file://h/a?file://u:pw7@h/b', '/x/h/a?file://u:%3Credacted%3E@h/b'],
    ['/x/file://h/a?ex://x://u:pw7@h', '/x/h/a?ex://x://u:%3Credacted%3E@h'],
    ['/x/file://h/a?x://h/b?code=c0de', '/x/h/a?x://h/b?code=%3Credacted%3E'],
    [
      '/x/file://h/a?x://u:p)w7@h/b?code=c0de',
      '/x/h/a?x://u:%3Credacted%3E@h/b?code=%3Credacted%3E',
    ],
    ['/x/file:///a?y://[::1]/b?code=c0de', '/x//a?y://[::1]/b?code=%3Credacted%3E'],
    ['/x/file://h/a@http:///u:pw7@h/b', '/x/h/a@http:///u:%3Credacted%3E@h/b'],
  ])('a url written in the query or after the path of a file: url: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('a nested url with extra slashes keeps them (apart from the password)', () => {
    expect(scrubTokens('https://h/p?a=1,http:///u:pw7@k/b')).toBe(
      'https://h/p?a=1,http:///u:%3Credacted%3E@k/b',
    );
    expect(scrubTokens('https://h/a?r=x:////u:p)w7@k/x&token=s3cr3t')).toBe(
      'https://h/a?r=x:////u:%3Credacted%3E@k/x&token=%3Credacted%3E',
    );
  });

  it('an authority that ends exactly at a closing bracket does not hide the bracket', () => {
    expect(scrubTokens('x://h/a@x://u:pw7@) y')).toBe('x://h/a@x://u:%3Credacted%3E@) y');
  });

  it('file: / webpack: urls with a path in place of an authority are read by their own rules, not collapsed', () => {
    expect(scrubTokens('file:///a:b@c/x')).toBe('/a:b@c/x');
    expect(scrubTokens('file:///u@h/a')).toBe('/u@h/a');
    expect(scrubTokens('webpack:///a:b@c/x')).toBe('a:b@c/x');
  });
});

describe('scrubTokens: the authority after the extra slashes of a nested url (#755)', () => {
  it.each([
    [' x://h/a@x:///u:p}w7@h/b?code=c0de&token=s3cr3t'],
    ['(x://x:///u:p}w7@h/b?code=c0de&token=s3cr3t'],
    ['/x/x://h/a@x:///u:p}w7@h/b?code=c0de&token=s3cr3t'],
  ])('a closing bracket in the password behind the extra slashes of a url written in a path: %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/w7|c0de|s3cr3t/);
  });
});

describe('scrubTokens: the url forms of #755 stay linear', () => {
  it('reads 200k characters of each shape once', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    // The fastest of two runs per shape, not of three: the bound is ~100x the linear cost on a laptop, but a wall-clock slowdown of ~45x was seen on the
    // contended Node 24 lane, and every extra 200k-character run costs ~13 s of wall time across the shapes there (#814). Two keeps a noise guard.
    const t = (s: string) => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 2; i++) {
        const t0 = clock.now();
        scrubTokens(s);
        best = Math.min(best, clock.now() - t0);
      }
      return best;
    };
    for (const unit of [
      '/x/file://h/a,',
      '/x/file://u:pw@',
      'file://h/a?r=1,x://',
      'file://h/a@x://u:p)',
      'x://h/a@x://[',
      'x://h/a@x://[::1]',
      'x://h/a@x://u:p)w@h/a)',
      'x://a)x://a)',
      'x://a@)x://a@)',
      'http:////',
      'http:///u:p@',
      'x:////[',
      'https://h/a?r=x:////u:p)',
      '&x://h/a&webpack://u@',
      'x://h/a@C:\\',
      'x://h/?r=y://u@[x]C:\\Users\\',
      '[aC:\\Users\\bob\\',
      'x://[::1]',
      '///',
    ]) {
      expect(t(unit.repeat(Math.ceil(200000 / unit.length)))).toBeLessThan(8000);
    }
    for (const [head, unit] of [
      ['x://h/a@x://', '[::1'],
      ['x://h/', 'a)'],
      ['x://h/a@x://u:p', ')'],
      ['http:', '/'],
      ['/x/file://h/a?', ','],
    ] as const) {
      expect(t(head + unit.repeat(Math.ceil(200000 / unit.length)))).toBeLessThan(8000);
    }
  }, 180_000);
});

describe('scrubTokens: a home path in the query of a file: url (#755)', () => {
  it.each([
    [String.raw`/x/file://h/a?r=y://u@[x]C:\Users\bob\a.js`],
    ['/x/file://h/a?p=/Users/bob/b'],
    ['/x/webpack://h/a#r=y://u@[x]/home/bob/b'],
    [String.raw`/x/file://h/a?r=1,x://h/?r=y://u@[x]C:\Users\bob\a.js`],
  ])('is redacted before the sanitizer re-encodes it: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bob');
  });

  it('the path of the file itself is left to the path pass', () => {
    expect(scrubTokens('file:///Users/bob/a.js?v=2')).toBe('~/a.js?v=2');
    expect(scrubTokens('/x/file:///Users/bob/a.js?v=2')).toBe('/x/~/a.js?v=2');
  });
});

describe('scrubTokens: a url written inside a path token (#755)', () => {
  it('every such token of a text is read, not only the first', () => {
    const out = scrubTokens('/x/file:///Users/bob/a /y/file:///Users/ann/b /z/webpack://u:pw7@h/c');
    expect(out).not.toMatch(/bob|ann|pw7/);
  });

  it('the part before the url is scrubbed as a path (a dependency is cut, a home is redacted)', () => {
    expect(scrubTokens('/a/node_modules/x/y/file:///b/c?v=2')).toBe('node_modules/x/y//b/c?v=2');
    expect(scrubTokens('/Users/bob/app/file:///b/c?v=2')).toBe('~/app//b/c?v=2');
  });
});

describe('scrubTokens: review round 1 of #755', () => {
  it('a long run of slashes inside a url segment is read once (not once per pair of slashes)', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    for (const text of [
      `x://h/(${'/'.repeat(200000)})`,
      `x://h/(${'/'.repeat(200000)}]`,
      `x://h${'/'.repeat(200000)})`,
      `x://h/(${'\\/'.repeat(100000)})`,
    ]) {
      const t0 = clock.now();
      scrubTokens(text);
      expect(clock.now() - t0).toBeLessThan(8000);
    }
  }, 180_000);

  it('a password in a file: url written inside a path token is redacted', () => {
    expect(scrubTokens('/x/file://u:p)SECRETPW@h/')).toBe('/x/u:%3Credacted%3E@h/');
  });

  it('a bracketed host after the userinfo of a nested url is part of its authority', () => {
    expect(scrubTokens(',x://h/a@x://u@[::1)]/?code=SECRETQ')).not.toContain('SECRETQ');
  });

  it('a JSON-escaped run of extra slashes before the userinfo of a nested url is read', () => {
    expect(scrubTokens('/x/y:\\/\\/\\/u:p)SECRETPW@h/')).not.toContain('SECRETPW');
  });
});

describe('scrubTokens: review round 2 of #755', () => {
  it.each([
    'x://h/a?msg=error:\\n/Users/bobuser/app.js',
    'https://h/a?m=fail:\\t/home/bobuser/a.js',
    '{"u":"https://h/a?m=Error:\\n/home/bobuser/a.js"}',
    String.raw`https:///h/C:\Users\bobuser\a.js`,
    String.raw`https://h/a,/p/C:\Users\bobuser\a.js`,
  ])('a home path after an escaped break, or a backslash drive after a path, is redacted: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bobuser');
  });

  it('an escaped break before a home path keeps the break', () => {
    expect(scrubTokens('x://h/a?msg=error:\\n/Users/bobuser/app.js')).toBe(
      'x://h/a?msg=error:\\n~/app.js',
    );
  });

  it.each([
    'https:///x://C:/Users/bobuser/a.js',
    'app:///x:///home/bobuser/a.js',
    String.raw`file:////a://C:\Users\bobuser\a`,
  ])('a home path after a url that starts right behind extra slashes is redacted: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bobuser');
  });

  it.each([
    String.raw`https://h/a?r=x://C:\Users\bobuser\u:PWSEC@h`,
    String.raw`x://x://C:\Users\bobuser\u:PWSEC@h`,
  ])('a home path that precedes the password of a nested url does not hide the password: %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/PWSEC|bobuser/);
  });

  it('a nested password after a comma in the path of a file: url is redacted by the url pass', () => {
    expect(scrubTokens('://webpack://file://,au:PWSEC@x://token=QSEC')).not.toContain('PWSEC');
  });

  it.each([
    ['/x/file://TOKEN@h/a', '/x/%3Credacted%3E@h/a'],
    ['at f (/x/file://TOKEN@h/a.js:1:2)', 'at f (/x/%3Credacted%3E@h/a.js:1:2)'],
    ['/u:webpack://PWSEC@', '/u:%3Credacted%3E@'],
    ['/x/webpack://ns@1.0.0/src/a.js', '/x/%3Credacted%3E@1.0.0/src/a.js'],
    ['/x/https://ghp_TOKEN123@github.com/a', '/x/https://%3Credacted%3E@github.com/a'],
  ])('the name of a userinfo glued into a path token is redacted, a token may be the name: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
    expect(scrubTokens(text)).not.toMatch(/TOKEN|PWSEC|ns@/);
  });

  it('the namespace of a top-level webpack:// frame path is kept', () => {
    expect(scrubTokens('webpack://ns@1.0.0/src/a.js')).toBe('ns@1.0.0/src/a.js');
    expect(scrubTokens('at f (webpack://@scope/app/a.js:1:2)')).toBe('at f (@scope/app/a.js:1:2)');
  });

  it('a long chain of urls in one token is read once', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    for (const unit of ['/x://a', '/x://C:/Users/bob', '/x:///a']) {
      const t0 = clock.now();
      scrubTokens(`https://h/a?r=${unit.repeat(Math.ceil(200000 / unit.length))}`);
      expect(clock.now() - t0).toBeLessThan(8000);
    }
  }, 180_000);
});

describe('scrubTokens: urls written one right behind another inside a path token (#755)', () => {
  it.each([
    'https://h/a?q=/x://y://C:/Users/bobuser/a.js',
    'https://h/a?q=/x://y://z://C:/Users/bobuser/a.js',
    'https://h/a?q=/Users/bobuser/x://y://k',
  ])('every url of the chain is read, so the home path behind it is redacted: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bobuser');
  });
});

describe('scrubTokens: review round 3 of #755', () => {
  it.each([
    ['/Users/bob://x', '~//x'],
    ['at f (/Users/bob://x:1:2)', 'at f (~//x:1:2)'],
    [String.raw`C:\Users\bob://h`, '~//h'],
    ['/home/bob-dev://h/a', '~//h/a'],
    ['x://h/a?p=,/Users/bob://h', 'x://h/a?p=,~//h'],
    [String.raw`x://h/a?p=C:\Users\bob://h`, 'x://h/a?p=~//h'],
  ])('a home user name glued to a `scheme://` is the home path, not a split point: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it('what follows such a user name is redacted too', () => {
    expect(scrubTokens('/home/bob?token=TKX9:///')).not.toMatch(/bob|TKX9/);
  });

  it.each([
    ['/data:BDX9x://h', 'data:%3Credacted%3E'],
    // (#777: the `}` is part of the body, as it is for a data: url after any other delimiter)
    ['\\/data:?token=TKX9file://}', 'data:%3Credacted%3E'],
  ])('the body of a data: url inside a path token is no url: %s', (text, expected) => {
    expect(scrubTokens(text)).toBe(expected);
  });

  it.each([
    ' x://h/data://usr:p)PWX9@h/a',
    '/x/x:///,a@h/data://usr:p)PWX9@h/a',
    ' x:///,a@h/data://usr:p)PWX9@h/a?token=TKX9',
  ])('a data:// url with a closing bracket in its userinfo is redacted whole: %s', (text) => {
    expect(scrubTokens(text)).not.toMatch(/PWX9|TKX9|usr/);
  });

  it.each([
    [String.raw`x://h/?p=C:\x&qC:\Users\bob\a`],
    [String.raw`x://h/?p=C:\x@qC:\Users\bob\a`],
    [String.raw`x://h/?p=\\c:\Users\bob\a`],
    ['x://h/?p=/X://C:/Users/bob/a'],
    [String.raw`//cC:///C:\Users\bob\\n/Users/bob/`],
    ['u:PWX9@:\\)=?p=h://Users/bob/C:\\Users\\bob\\C:\\Users\\bob\\'],
  ])('the home path is found whatever stands around it: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bob');
  });
});

describe('scrubTokens: the home-first split stays linear (#755 review round 3)', () => {
  it('reads a long chain of home paths and urls in one token once', () => {
    const clock = { now: cpuNowMs }; // this thread's CPU time (ms): a busy machine does not inflate it (#795)
    for (const unit of [
      '/Users/bob://x',
      '/home/a/data:x://',
      String.raw`C:\Users\bob://h`,
      '/x://a/Users/bob',
    ]) {
      const t0 = clock.now();
      scrubTokens(unit.repeat(Math.ceil(200000 / unit.length)));
      expect(clock.now() - t0).toBeLessThan(8000);
    }
  }, 180_000);
});

describe('scrubTokens: review of the post-round-3 logic of #755', () => {
  it.each([
    ['(/x/file:///h://h://&token=QSEC', 'QSEC'],
    ['"C:/file:///c://c://&token=QSEC', 'QSEC'],
    ['(/Users/HOMESEC/x://c://NMSEC@u:PWSEC@h://file://', 'NMSEC'],
    ['(/Users/HOMESEC/x://c://NMSEC@u:PWSEC@h://file://', 'PWSEC'],
    ['(/Users/HOMESEC/x://c://NMSEC@u:PWSEC@h://file://', 'HOMESEC'],
  ])('the nested urls at the front of a url cut from a path token are all scrubbed (the scan restarts at the front): %s', (text, secret) => {
    expect(scrubTokens(text)).not.toContain(secret);
  });

  it.each([
    ['/Users/bob:file://NMSEC@h/a', 'NMSEC'],
    ['/Users/bob#webpack://NMSEC@h/a', 'NMSEC'],
    ['/home/bob?file://NMSEC@h/a', 'NMSEC'],
    ['C:\\Users\\bob:file://NMSEC@h/a', 'NMSEC'],
    ['/Users/bob:file://NMSEC@h/a', 'bob'],
  ])('a home user name glued to file: / webpack: leaves no userinfo name behind: %s', (text, secret) => {
    expect(scrubTokens(text)).not.toContain(secret);
  });

  it.each([
    ['a.js/data://usr:PWSEC@h\\Users\\HOMESEC\\webpack://NMSEC@h', 'PWSEC'],
    ['a.js/data://usr:PWSEC@h\\Users\\HOMESEC\\webpack://NMSEC@h', 'HOMESEC'],
    ['a.js/data://usr:PWSEC@h\\Users\\HOMESEC\\webpack://NMSEC@h', 'NMSEC'],
    ["'C:/data://home/HOMESECc://=)", 'HOMESEC'],
    ['\\data://data:webpack:///usr:PWSEC@hC:/Users/HOMESEC/', 'PWSEC'],
    ['\\data://data:webpack:///usr:PWSEC@hC:/Users/HOMESEC/', 'HOMESEC'],
  ])('a data:// url is redacted whole, up to the end of its token: %s', (text, secret) => {
    expect(scrubTokens(text)).not.toContain(secret);
  });
});

describe('scrubTokens: the home-first split of a url query (#755, review of b19a3b6)', () => {
  it.each([
    ['file://h/a?r=/Users/bob:https://u:PWSEC@h', 'PWSEC'],
    ['webpack://ns/a.js?r=/Users/bob:https://u:PWSEC@h/x', 'PWSEC'],
    [',/Users/HOMESECfile://usr:PWSEC@h://&token=QSECx:///x/', 'QSEC'],
    [',/Users/HOMESECfile://usr:PWSEC@h://&token=QSECx:///x/', 'PWSEC'],
    [',/Users/HOMESECfile://usr:PWSEC@h://&token=QSECx:///x/', 'HOMESEC'],
    ['x/data://[a)PWSEC]/c', 'PWSEC'],
  ])('no secret is left: %s', (text, secret) => {
    expect(scrubTokens(text)).not.toContain(secret);
  });
});

describe('scrubTokens: the token goes to the frame rules with its userinfo names already redacted (#755)', () => {
  it.each([
    '/Users/bob:file://h/b/file://NMSEC@h/a',
    '/Users/bob:webpack://h/b/file://NMSEC@h/a',
    '/Users/bob:file://h/b/webpack://NMSEC@h/a',
  ])('a bare name after the url the home path swallowed is redacted: %s', (text) => {
    const out = scrubTokens(text);
    expect(out).not.toContain('NMSEC');
    expect(out).not.toContain('bob');
  });
});

describe('scrubTokens: a data: body after a path segment, a punctuated userinfo name in a path token (#777)', () => {
  it.each([
    ['/x/data:text/plain,BODYSEC', 'BODYSEC'],
    ['/x/y/DATA:text/plain,BODYSEC', 'BODYSEC'],
    ['at /x/data:text/plain,BODYSEC (a.js:1:2)', 'BODYSEC'],
    ['(/x/data:text/plain,BODYSEC)', 'BODYSEC'],
    ['/x/data:;base64,BODYSEC:1:2', 'BODYSEC'],
    ['/x/data:text/plain,a-https://u:PWSEC@h/q', 'PWSEC'],
    ['/x/data:text/plain,a-https://u:PWSEC@h/q', 'a-https'],
    [String.raw`"\/x\/data:text\/plain,BODYSEC"`, 'BODYSEC'],
    ['x://h/a/data:text/plain,BODYSEC', 'BODYSEC'],
    ['/x/data:/x,BODYSEC', 'BODYSEC'],
    ['/x/data:/x/y,BODYSEC', 'BODYSEC'],
    ['C:\\x\\data:text/plain,BODYSEC', 'BODYSEC'],
    ['"C:\\\\x\\\\data:text/plain,BODYSEC"', 'BODYSEC'],
    ['C:\\data:text/plain,BODYSEC', 'BODYSEC'],
  ])('the body is gone: %s', (text, secret) => {
    expect(scrubTokens(text)).not.toContain(secret);
  });

  it.each([
    ['/x/file://NAMESEC,TAILSEC@h/a', ['NAMESEC', 'TAILSEC']],
    ['/x/file://NAMESEC;TAILSEC@h/a', ['NAMESEC', 'TAILSEC']],
    ['/x/y/webpack://NAMESEC,TAILSEC@h/a?v=2', ['NAMESEC', 'TAILSEC']],
    ['/x/https://NAMESEC,TAILSEC@h/a', ['NAMESEC', 'TAILSEC']],
    ['/x/file://NAME(SEC,TAIL)SEC@h/a', ['NAME', 'TAIL']],
    ['a /x/file://NAMESEC,TAILSEC@h/a b', ['NAMESEC', 'TAILSEC']],
    [String.raw`\/x\/file:\/\/NAMESEC,TAILSEC@h\/a`, ['NAMESEC', 'TAILSEC']],
  ])('the whole name is gone: %s', (text, secrets) => {
    const out = scrubTokens(text);
    for (const s of secrets) expect(out).not.toContain(s);
  });

  it.each([
    '/app//a,b@/Users/bob/x',
    'at /app//a,b@/home/bob/x.js:1:2',
    'x /a//(b@/Users/bob/c',
  ])('a `//…@` that is no url authority does not swallow the home path behind it: %s', (text) => {
    expect(scrubTokens(text)).not.toContain('bob');
  });

  it('a url path segment that starts with data: is redacted whole (over-redaction on purpose)', () => {
    expect(scrubTokens('https://h/api/data:export')).toBe('https://h/api/data:%3Credacted%3E');
  });

  it('leaves ordinary urls and paths alone', () => {
    for (const t of [
      'https://h/a/metadata:x/b',
      'C:\\app\\metadata:x\\b.js:1:2',
      '/app/my-data:x/b.js:1:2',
      'https://h/a,b@c',
      '/app/a//b,c@d',
      'at f (/app/src/a.js:1:2)',
    ])
      expect(scrubTokens(t), t).toBe(t);
  });
});

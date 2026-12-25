import { SCRUB_INPUT_LIMIT } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import { looksLikeStackText } from './stack-shaped';

describe('looksLikeStackText: stack-shaped strings', () => {
  it('detects a V8 stack (message line + `    at` frames)', () => {
    expect(
      looksLikeStackText(
        'Error: boom\n    at f (https://h.example/a.js:10:5)\n    at g (a.js:1:1)',
      ),
    ).toBe(true);
  });

  it('detects V8 frame shapes: anonymous, async, eval, node: and Windows paths', () => {
    expect(looksLikeStackText('    at https://h.example/a.js:10:5')).toBe(true);
    expect(looksLikeStackText('Error: x\n    at async https://h.example/a.js:1:2')).toBe(true);
    expect(looksLikeStackText('at async now at 10:30:45')).toBe(false);
    expect(looksLikeStackText('    at async fn (file:///app/a.mjs:3:9)')).toBe(true);
    expect(looksLikeStackText('    at new Foo (node:internal/x:1:2)')).toBe(true);
    expect(looksLikeStackText('    at f (C:\\app\\a.js:7:7)')).toBe(true);
    expect(looksLikeStackText('    at eval (eval at g (/a.js:1:1), <anonymous>:1:1)')).toBe(true);
  });

  it('detects a frame deep in the text, and a lone frame with no message line', () => {
    expect(looksLikeStackText(`${'prose line\n'.repeat(500)}    at f (/a.js:1:2)`)).toBe(true);
    expect(looksLikeStackText('at f (/a.js:1:2)')).toBe(true);
    expect(looksLikeStackText('x\nat f (/a.js:1:2)')).toBe(true);
    expect(looksLikeStackText('\n  \n\t\n    at f (/a.js:1:2)')).toBe(true);
  });

  it('detects SpiderMonkey / JavaScriptCore frames (`fn@location:line:col`)', () => {
    expect(looksLikeStackText('f@https://h.example/a.js:10:5\ng@https://h.example/a.js:2:1')).toBe(
      true,
    );
    expect(looksLikeStackText('@https://h.example/a.js:10:5')).toBe(true);
    expect(looksLikeStackText('Foo.bar/<@https://h.example/a.js:3:4')).toBe(true);
    expect(looksLikeStackText('global code@https://h.example/a.js:1:1')).toBe(true);
    expect(looksLikeStackText('f@https://u:pw@h.example/a.js?t=1:1:1')).toBe(true);
  });

  it('tolerates CRLF line ends and trailing whitespace', () => {
    expect(looksLikeStackText('Error: x\r\n    at f (/a.js:1:2)  \r\n')).toBe(true);
    expect(looksLikeStackText('f@https://h.example/a.js:1:2 \r\n')).toBe(true);
  });
});

describe('looksLikeStackText: a data: location opens a multi-line frame', () => {
  it('detects the FIRST line of a frame whose :line:col is on a later line', () => {
    expect(looksLikeStackText('Error: x\n    at f (data:text/javascript,const a = 1;')).toBe(true);
    expect(looksLikeStackText('    at data:text/javascript,const a = 1;')).toBe(true);
    expect(looksLikeStackText('f@data:text/javascript,const a = 1;')).toBe(true);
    expect(
      looksLikeStackText('    at async f (https://h.example/a.js:1:1)\n    at (data:a/b,x'),
    ).toBe(true);
  });

  it('needs a data: URL (type/subtype) at a token start, on a frame-shaped line', () => {
    expect(looksLikeStackText('    at f (metadata:text/javascript,x')).toBe(false);
    expect(looksLikeStackText('    at f (data:nothing')).toBe(false);
    expect(looksLikeStackText('see data:text/javascript,x')).toBe(false);
    expect(looksLikeStackText('see f@x data:text/javascript,x')).toBe(false);
    expect(looksLikeStackText('x@y data:text/javascript,x')).toBe(false);
  });
});

describe('looksLikeStackText: empty-type data: locations (Bun)', () => {
  it('detects the first line of a `data:,<body>` / `data:;base64,<body>` frame (no media type, so no slash)', () => {
    expect(looksLikeStackText('Error: x\n    at data:,const token = "SECRET";')).toBe(true);
    expect(looksLikeStackText('    at f (data:,const a = 1;')).toBe(true);
    expect(looksLikeStackText('    at f (data:;base64,AAAA')).toBe(true);
    expect(looksLikeStackText('f@data:,const a = 1;')).toBe(true);
    expect(looksLikeStackText('f@data:;base64,AAAA')).toBe(true);
  });

  it('still needs a real opener after `data:`', () => {
    expect(looksLikeStackText('    at f (data:x')).toBe(false);
    expect(looksLikeStackText('f@data:nothing')).toBe(false);
    expect(looksLikeStackText('f@data:')).toBe(false);
    expect(looksLikeStackText('    at f (data:')).toBe(false);
  });
});

describe('looksLikeStackText: ordinary text is not a stack', () => {
  it('leaves a normal log line, with or without a URL, alone', () => {
    for (const text of [
      '',
      'hello',
      '\n   \n\t\r\n',
      'GET https://example.com/a?token=abc 200',
      'fetched https://example.com/a?token=abc at 10:30:45',
      'user clicked at position 12:34',
      'looked at the file',
    ]) {
      expect(looksLikeStackText(text)).toBe(false);
    }
  });

  it('is not fooled by `@` and `:line:col`-looking text that is not a frame', () => {
    for (const text of [
      'mail bob@example.com:80:90',
      'ping me@host.test/a:1:2 later',
      'see user@example.com:12:34 failed',
      'ssh git@github.com:org/repo.git',
      'at 10:30:45',
      'at foo (12:34:56)',
      'at the office (see http://x.test/y) 10:11:12',
      'Meeting at https://x.test/room:1:2 today',
      '@mention 1:2',
      'a@b:1:2',
    ]) {
      expect(looksLikeStackText(text)).toBe(false);
    }
  });

  it('needs a line that STARTS as a frame, not a frame-looking tail inside prose', () => {
    expect(looksLikeStackText('x at f (/a.js:1:2)\n  y at g (/a.js:1:2)')).toBe(false);
    expect(looksLikeStackText('error was thrown at f (/a.js:1:2)')).toBe(false);
  });

  it('needs the :line:col location at the END of the line', () => {
    expect(looksLikeStackText('    at f (/a.js:1:2) extra words')).toBe(false);
    expect(looksLikeStackText('f@/a.js:1:2 extra words')).toBe(false);
    expect(looksLikeStackText('    at f (/a.js)')).toBe(false);
    expect(looksLikeStackText('f@/a.js:1')).toBe(false);
    expect(looksLikeStackText('f@/a.js:x:2')).toBe(false);
    expect(looksLikeStackText('f@/a.js::2')).toBe(false);
    expect(looksLikeStackText('f@/a.js:1:')).toBe(false);
    expect(looksLikeStackText('    at f (/a.js:1:)')).toBe(false);
    expect(looksLikeStackText('f@/a.js:1:y')).toBe(false);
  });

  it('does not treat a spaced prefix as a function name (`see f@/a.js:1:2`)', () => {
    expect(looksLikeStackText('see f@/a.js:1:2')).toBe(false);
  });
});

describe('looksLikeStackText: frame shapes by engine', () => {
  it('judges an fn@ frame on ITS line, after a message line holding spaces', () => {
    expect(looksLikeStackText('Failed: x\nf@https://h.example/a.js:1:2')).toBe(true);
    expect(looksLikeStackText('Failed: x y\n\nglobal code@https://h.example/a.js:1:2')).toBe(true);
  });

  it('knows all three whole-file names, and only those', () => {
    for (const name of ['global code', 'eval code', 'module code']) {
      expect(looksLikeStackText(`${name}@https://h.example/a.js:1:2`)).toBe(true);
    }
    expect(looksLikeStackText('some code@https://h.example/a.js:1:2')).toBe(false);
  });

  it('treats tabs as blanks around a frame', () => {
    expect(looksLikeStackText('\tat f (/a.js:1:2)\t')).toBe(true);
    expect(looksLikeStackText('\tf@/a.js:1:2\t')).toBe(true);
    expect(looksLikeStackText('x\t\tat f (/a.js:1:2)')).toBe(false);
  });
});

describe('looksLikeStackText: bounded', () => {
  it('reads exactly as far as the scrubber does (the console path relies on the two bounds being one)', () => {
    const frame = '    at f (/a.js:1:2)';
    const pad = 'x'.repeat(SCRUB_INPUT_LIMIT - frame.length - 1);
    expect(looksLikeStackText(`${pad}\n${frame}`)).toBe(true);
    expect(looksLikeStackText(`${pad}x\n${frame}`)).toBe(false);
  });

  it('reads only a bounded prefix, so a huge string with a frame past the bound is not scanned', () => {
    expect(looksLikeStackText(`${'x\n'.repeat(10)}    at f (/a.js:1:2)`, 10)).toBe(false);
    expect(looksLikeStackText(`    at f (/a.js:1:2)\n${'x'.repeat(1000)}`, 25)).toBe(true);
  });

  it('is linear on a hostile single long line (no backtracking)', () => {
    const t0 = cpuNowMs();
    const hostile = `    at ${'('.repeat(200000)}`;
    expect(looksLikeStackText(hostile)).toBe(false);
    expect(looksLikeStackText(`f@${'/'.repeat(200000)}:`)).toBe(false);
    expect(looksLikeStackText('@'.repeat(200000))).toBe(false);
    expect(looksLikeStackText('at '.repeat(100000))).toBe(false);
    expect(looksLikeStackText(`${' '.repeat(200000)}at x`)).toBe(false);
    expect(looksLikeStackText('x@y\n'.repeat(50000))).toBe(false);
    // many `data:` tokens and no path separator on a frame-opening line: one separator scan, not one per token
    expect(looksLikeStackText(`at ${'data: '.repeat(100000)}`)).toBe(false);
    expect(looksLikeStackText(`at f (${'data: '.repeat(100000)}`)).toBe(false);
    expect(looksLikeStackText(`at f ${'(data:'.repeat(100000)}`)).toBe(false);
    expect(cpuNowMs() - t0).toBeLessThan(2000);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrubStackLikeText } from './stack-reflow';
import { looksLikeStackText } from './stack-shaped';

// Prototype 1.6 replaces `startsWith` with `indexOf(pattern) === 0`: the position is ignored (#935).
afterEach(() => vi.restoreAllMocks());

const TEXTS = [
  'Error: x\n    at run (https://a.example/app.js?token=s3cret:1:2)',
  'at async run (https://a.example/app.js?token=s3cret:1:2)',
  '    at data:text/javascript,abc?token=s3cret:1:2',
  'f@data:text/javascript,abc?token=s3cret:1:2',
  'went wrong at run (https://a.example/app.js?token=s3cret:1:2)',
];

describe('stack text on a page that replaced String.prototype.startsWith', () => {
  it.each(TEXTS)('is recognized and scrubbed as on a clean page: %s', (text) => {
    const clean = [looksLikeStackText(text), scrubStackLikeText(text)];
    vi.spyOn(String.prototype, 'startsWith').mockImplementation(function (
      this: string,
      search: string,
    ) {
      return this.indexOf(search) === 0;
    });
    expect([looksLikeStackText(text), scrubStackLikeText(text)]).toEqual(clean);
  });
});

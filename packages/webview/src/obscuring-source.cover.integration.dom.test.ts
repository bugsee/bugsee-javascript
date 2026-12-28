// @vitest-environment jsdom
import { forgetRecentReplacements, isSensitiveInput, isSensitiveLatchCovered } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource, type ObscuringSource } from './obscuring-source';

// #909: the real latch watch and the real source on one document: a password field replaced by a text one stays latched
// whichever of the two is standing when the swap, the delivery and the stop happen.
// The watch is internal to the browser package, and a static path into it would break this package's `rootDir`.
const WATCH = '../../browser/src/sensitive-latch-watch';
const { watchSensitiveTypeFlips } = (await vi.importActual(WATCH)) as {
  watchSensitiveTypeFlips: () => () => void;
};

let release: () => void = () => {};
let src: ObscuringSource;

const make = (): ObscuringSource =>
  createObscuringSource({ document, onChange: () => {}, onError: () => {} });

/** Swap the password field under `root` for a text one. The old one is never read, so only a latch can know it. */
const planted = (root: ParentNode = document.body) => {
  const old = document.createElement('input');
  old.type = 'password';
  root.append(old);
  return () => {
    const next = document.createElement('input');
    old.replaceWith(next);
    return next;
  };
};
const delivered = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  forgetRecentReplacements();
  document.body.replaceChildren();
  release = watchSensitiveTypeFlips();
  src = make();
});

afterEach(() => {
  src.stop();
  release();
});

describe('the watch and the source together', () => {
  it('latch a swap delivered to both', async () => {
    const swap = planted();
    src.start();
    await delivered();
    const next = swap();
    await delivered();
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('latch a swap made just before the source starts, though it delivers something else next', async () => {
    const swap = planted();
    await delivered();
    const next = swap();
    src.start();
    document.body.append(document.createElement('div'));
    await delivered();
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('latch a swap made in the task the source stops in', async () => {
    const swap = planted();
    src.start();
    await delivered();
    const next = swap();
    src.stop();
    await delivered();
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('latch a swap inside a shadow root that arrived while covered, stopped in the same task', async () => {
    src.start();
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    const swap = planted(root);
    document.body.append(host);
    await delivered();
    const next = swap();
    src.stop();
    await delivered();
    expect(isSensitiveInput(next)).toBe(true);
  });

  it('leave the watch uncovered after a start that failed past the observer', () => {
    const own = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        addEventListener: () => {
          throw new Error('hostile');
        },
      },
    });
    try {
      src.start();
      expect(isSensitiveLatchCovered(document)).toBe(false);
    } finally {
      if (own === undefined) delete (document as { fonts?: unknown }).fonts;
      else Object.defineProperty(document, 'fonts', own);
    }
  });
});

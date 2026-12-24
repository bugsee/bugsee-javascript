import { describe, expect, it } from 'vitest';
import { assembleBundleStream } from './stubs/bundle-stream-assembler';
import { createChunkCaptureStore } from './stubs/chunk-capture-store';
import { assembleFromSnapshot, enqueueOwningBody } from './stubs/recovered-bundle';
import { leanUnavailable } from './unavailable';

describe('lean stubs', () => {
  it('leanUnavailable throws a distinctive, self-explaining error', () => {
    expect(() => leanUnavailable('mod', 'fn')).toThrow(
      /@bugsee\/webview: mod\.fn is not part of the injectable bundle/,
    );
  });

  it.each([
    ['bundle-stream-assembler.assembleBundleStream', assembleBundleStream],
    ['chunk-capture-store.createChunkCaptureStore', createChunkCaptureStore],
    ['recovered-bundle.assembleFromSnapshot', assembleFromSnapshot],
    ['recovered-bundle.enqueueOwningBody', enqueueOwningBody],
  ])('%s fails loud, naming itself, when reached', (name, fn) => {
    expect(() => (fn as () => never)()).toThrow(`${name} is not part of the injectable bundle`);
  });
});

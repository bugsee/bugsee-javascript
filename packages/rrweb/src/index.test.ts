import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { record } from './index';

const require = createRequire(import.meta.url);

describe('@bugsee/rrweb wrapper', () => {
  it('re-exports the rrweb record function (the single record-path import point)', () => {
    // The wrapper decouples @bugsee/replay from rrweb's packaging — swapping npm → the Bugsee fork touches
    // only this module. Assert the value it forwards is rrweb's callable record().
    expect(typeof record).toBe('function');
  });

  it('is wired to the 2.4.0-labelled record-only bundle', () => {
    const pkg = JSON.parse(
      readFileSync(join(dirname(require.resolve('@bugsee/rrweb-record')), 'package.json'), 'utf8'),
    ) as { version: string };
    expect(pkg.version).toBe('2.4.0');
  });

  // Provenance pin: the vendored bundle is the ONLY copy until bugsee/rrweb has a bugsee-dist branch, so a
  // silent swap (e.g. a plain upstream build) must fail loudly. Update together with the README when rebuilt.
  it('pins the vendored record.js by sha256', () => {
    const file = join(dirname(require.resolve('@bugsee/rrweb-record')), 'record.js');
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    expect(sha).toBe('e54d950ed5ee471144c9b2775fbda71c6ba2dc7cda406fe5cc74e293c9e129a6');
  });

  it('records media interaction for a <video> inside an iframe (cross-realm nodeName check)', async () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument as Document;
    const video = doc.createElement('video');
    doc.body.appendChild(video);
    const events: Array<{ type: number; data: { source?: number; type?: number } }> = [];
    const stop = record({ emit: (e) => events.push(e as never), recordCrossOriginIframes: false });
    await new Promise((r) => setTimeout(r, 50));
    video.dispatchEvent(new (doc.defaultView as unknown as typeof globalThis).Event('play'));
    await new Promise((r) => setTimeout(r, 50));
    stop?.();
    iframe.remove();
    // IncrementalSource.MediaInteraction === 7. Upstream's `instanceof HTMLMediaElement` is false across
    // realms and would drop this event.
    expect(events.some((e) => e.type === 3 && e.data.source === 7)).toBe(true);
  });

  // P4: a blocked iframe is a placeholder only — its document is never serialized. The replay iframe-guard
  // is defence in depth; this pins the vendored recorder itself. The unblocked control proves jsdom can
  // record iframe content, so a missing secret is the block, not a harness gap.
  async function recordIframeSecret(blockSelector: string | null): Promise<string> {
    const iframe = document.createElement('iframe');
    iframe.className = 'secret-frame';
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument as Document;
    const secret = 'IFRAME_SECRET_SHOULD_NOT_LEAK';
    doc.body.textContent = secret;
    const events: unknown[] = [];
    const stop = record({
      emit: (e) => events.push(e),
      blockSelector,
      recordCrossOriginIframes: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    stop?.();
    iframe.remove();
    return JSON.stringify(events);
  }

  it('serializes an unblocked iframe document (control for the P4 block test)', async () => {
    expect(await recordIframeSecret(null)).toContain('IFRAME_SECRET_SHOULD_NOT_LEAK');
  });

  it('does not serialize a blocked iframe document (P4 iframe-block)', async () => {
    expect(await recordIframeSecret('.secret-frame')).not.toContain(
      'IFRAME_SECRET_SHOULD_NOT_LEAK',
    );
  });
});

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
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

  // Dev-env guard (#383): a `file:` dependency is installed as a COPY, so editing/pulling a change to the
  // vendored recorder left the old record.js running until a clean reinstall. `workspace:*` (vendor/* is a workspace package) makes it a symlink;
  // this fails loudly (instead of as confusing e2e failures) if it ever resolves to a copy again.
  it('resolves @bugsee/rrweb-record to the vendored file, not a stale copy', () => {
    const resolved = join(dirname(require.resolve('@bugsee/rrweb-record')), 'record.js');
    const vendored = resolve(__dirname, '../../../vendor/rrweb-record/record.js');
    const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
    expect(
      sha(resolved),
      'node_modules holds a stale copy of vendor/rrweb-record: run a clean reinstall ' +
        '(rm -rf node_modules packages/rrweb/node_modules && pnpm install)',
    ).toBe(sha(vendored));
  });

  // Provenance pin: the vendored bundle is the ONLY copy until bugsee/rrweb has a bugsee-dist branch, so a
  // silent swap (e.g. a plain upstream build) must fail loudly. Update together with the README when rebuilt.
  it('pins the vendored record.js by sha256', () => {
    const file = join(dirname(require.resolve('@bugsee/rrweb-record')), 'record.js');
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    expect(sha).toBe('a3ddbc58d9d8fbdf13efa30255644b596d810b845d888f00af184fb6c378f0eb');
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
  async function recordIframeSecret(blockSelector?: string): Promise<string> {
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
    expect(await recordIframeSecret()).toContain('IFRAME_SECRET_SHOULD_NOT_LEAK');
  });

  it('does not serialize a blocked iframe document (P4 iframe-block)', async () => {
    expect(await recordIframeSecret('.secret-frame')).not.toContain(
      'IFRAME_SECRET_SHOULD_NOT_LEAK',
    );
  });

  // P5a-c: privacy patches of the vendored recorder, pinned at the SDK boundary so a bundle swap cannot
  // silently drop them (each is a leak, not a rendering nicety).
  type SnapNode = {
    tagName?: string;
    attributes?: Record<string, unknown>;
    childNodes?: SnapNode[];
  };
  const fullSnapshot = (events: unknown[]): SnapNode =>
    (events.find((e) => (e as { type: number }).type === 2) as { data: { node: SnapNode } }).data
      .node;
  const inputsOf = (n: SnapNode, out: SnapNode[] = []): SnapNode[] => {
    if (n.tagName === 'input') out.push(n);
    for (const c of n.childNodes ?? []) inputsOf(c, out);
    return out;
  };
  async function snapshotOf(html: string, options: Record<string, unknown>): Promise<SnapNode> {
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    const events: unknown[] = [];
    try {
      const stop = record({ emit: (e) => events.push(e), ...options });
      await new Promise((r) => setTimeout(r, 30));
      stop?.();
      return fullSnapshot(events);
    } finally {
      host.remove();
    }
  }

  it('does not replay the server-rendered default of a cleared input (P5a)', async () => {
    const host = document.createElement('div');
    host.innerHTML =
      '<input id="p5a" type="password" value="hunter2-default">' +
      '<input id="p5a-live" type="text" value="LIVE_DEFAULT">';
    document.body.appendChild(host);
    try {
      (document.getElementById('p5a') as HTMLInputElement).value = '';
      const events: unknown[] = [];
      const stop = record({ emit: (e) => events.push(e), maskAllInputs: false });
      await new Promise((r) => setTimeout(r, 30));
      stop?.();
      // control: the snapshot WAS taken and the untouched input's value is in it (maskAllInputs is off for
      // text), so a missing secret is the patch, not an empty recording
      expect(JSON.stringify(events)).toContain('LIVE_DEFAULT');
      expect(JSON.stringify(events)).not.toContain('hunter2-default');
    } finally {
      host.remove();
    }
  });

  it('masks a hidden (CSRF) input under maskAllInputs (P5b)', async () => {
    const snap = await snapshotOf('<input type="hidden" value="csrf-token-123">', {
      maskAllInputs: true,
    });
    expect(JSON.stringify(snap)).not.toContain('csrf-token-123');
  });

  it('leaves a hidden input alone when maskAllInputs is off (P5b opt-out control)', async () => {
    const snap = await snapshotOf('<input type="hidden" value="csrf-token-123">', {
      maskAllInputs: false,
    });
    expect(inputsOf(snap).some((i) => i.attributes?.value === 'csrf-token-123')).toBe(true);
  });

  it('masks text inside a shadow root whose host carries the mask class (P5c)', async () => {
    const host = document.createElement('div');
    host.className = 'rr-mask';
    document.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).innerHTML = '<p>SHADOW_SECRET_TEXT</p>';
    const events: unknown[] = [];
    const stop = record({ emit: (e) => events.push(e) });
    await new Promise((r) => setTimeout(r, 30));
    stop?.();
    host.remove();
    expect(JSON.stringify(events)).not.toContain('SHADOW_SECRET_TEXT');
  });

  async function recordShadow(
    build: (host: HTMLElement) => ShadowRoot,
    options: Record<string, unknown> = {},
  ): Promise<string> {
    const wrapper = document.createElement('section');
    wrapper.className = 'unmask-wrapper';
    const host = document.createElement('div');
    wrapper.appendChild(host);
    document.body.appendChild(wrapper);
    const events: unknown[] = [];
    try {
      build(host);
      const stop = record({ emit: (e) => events.push(e), ...options });
      await new Promise((r) => setTimeout(r, 30));
      stop?.();
      return JSON.stringify(events);
    } finally {
      wrapper.remove();
    }
  }

  it('masks a text node placed DIRECTLY in a masked host shadow root (P5c)', async () => {
    const out = await recordShadow((host) => {
      host.className = 'rr-mask';
      const root = host.attachShadow({ mode: 'open' });
      root.appendChild(document.createTextNode('DIRECT_SHADOW_SECRET'));
      return root;
    });
    expect(out).not.toContain('DIRECT_SHADOW_SECRET');
  });

  it('records a text node placed directly in an unmasked shadow root (P5c direct-text control)', async () => {
    const out = await recordShadow((host) => {
      const root = host.attachShadow({ mode: 'open' });
      root.appendChild(document.createTextNode('DIRECT_SHADOW_PLAIN'));
      return root;
    });
    expect(out).toContain('DIRECT_SHADOW_PLAIN');
  });

  it('fails closed: an unmask mark above a shadow host does not expose its text under maskAllText (P5c)', async () => {
    const opts = { maskAllText: true, unmaskTextSelector: '.unmask-wrapper' };
    const out = await recordShadow((host) => {
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<p>UNMASK_ABOVE_SECRET</p>';
      root.appendChild(document.createTextNode('UNMASK_ABOVE_DIRECT'));
      return root;
    }, opts);
    expect(out).not.toContain('UNMASK_ABOVE_SECRET');
    expect(out).not.toContain('UNMASK_ABOVE_DIRECT');
  });

  it('an unmask mark inside the shadow root still unmasks (P5c unmask control)', async () => {
    const out = await recordShadow(
      (host) => {
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<p class="ok">UNMASK_INSIDE_PLAIN</p>';
        return root;
      },
      { maskAllText: true, unmaskTextSelector: '.ok' },
    );
    expect(out).toContain('UNMASK_INSIDE_PLAIN');
  });

  it('still records shadow text when no mask applies (P5c control)', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.attachShadow({ mode: 'open' }).innerHTML = '<p>SHADOW_PLAIN_TEXT</p>';
    const events: unknown[] = [];
    const stop = record({ emit: (e) => events.push(e) });
    await new Promise((r) => setTimeout(r, 30));
    stop?.();
    host.remove();
    expect(JSON.stringify(events)).toContain('SHADOW_PLAIN_TEXT');
  });
});

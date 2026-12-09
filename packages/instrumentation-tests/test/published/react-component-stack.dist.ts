import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReportingRequest, TriggerPipeline } from '@bugsee/core';
import * as core from '@bugsee/core';
import { linkComponentStack, reportReactError } from '@bugsee/react';
import { describe, expect, it } from 'vitest';

// The PUBLISHED @bugsee/react against the PUBLISHED @bugsee/core (vitest.dist.config.ts resolves every @bugsee/* to its built dist).
// The component stack is kept by core beside the reported error, in a registry that react WRITES (through core) and the client READS.
// When react's dist inlined core (core was only a devDependency), react wrote into its own copy of that registry and the client read
// core's: the stack was shown nowhere, and because the link "succeeded" the description fallback was skipped too.
const COMPONENT_STACK = '\n    in Widget (at App.tsx:10)\n    in App';
const coreDist = fileURLToPath(new URL('../../../core/dist/index.js', import.meta.url));
const reactDist = fileURLToPath(new URL('../../../react/dist/index.js', import.meta.url));

/**
 * The files of the code that reads `error.cause` while `link` runs: the raw call sites (vitest maps a stack STRING back to `src` through
 * the dist's source maps, which would hide which file really ran).
 */
function callerFiles(link: (error: Error) => unknown): string {
  let files: string[] = [];
  const error = new Error('probe');
  Object.defineProperty(error, 'cause', {
    get() {
      const v8 = Error as unknown as {
        prepareStackTrace?: (e: Error, sites: Array<{ getFileName(): string | null }>) => unknown;
      };
      const previous = v8.prepareStackTrace;
      v8.prepareStackTrace = (_e, sites) => sites;
      try {
        const sites = new Error().stack as unknown as Array<{ getFileName(): string | null }>;
        files = sites.map((site) => String(site.getFileName()));
      } finally {
        v8.prepareStackTrace = previous;
      }
      return undefined;
    },
  });
  link(error);
  return files.join('\n');
}

describe('the published @bugsee/react with the published @bugsee/core', () => {
  it('runs the BUILT files (not src), and react calls into core rather than a copy of it', () => {
    expect(existsSync(coreDist) && existsSync(reactDist)).toBe(true);
    const files = callerFiles((error) => linkComponentStack(error, COMPONENT_STACK));
    expect(files).toContain('/packages/react/dist/index.js');
    expect(files).toContain('/packages/core/dist/index.js'); // the registry code runs in core's dist, not inside react's
  });

  it('a component stack linked by react is shown by core: last link, display_only', () => {
    const error = new Error('boom');
    expect(linkComponentStack(error, COMPONENT_STACK)).toBe(true);
    const link = core.buildCrashJson(error).exception.cause;
    expect(link?.reason).toBe(`React component stack:${COMPONENT_STACK}`);
    expect(link?.display_only).toBe(true);
  });

  it('through a real client: the report carries it in crash.json and in its description', async () => {
    const sent: ReportingRequest[] = [];
    const triggerPipeline = {
      report: (request: ReportingRequest) => {
        sent.push(request);
        return Promise.resolve({ ok: true });
      },
    } as unknown as TriggerPipeline;
    const client = core.createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: () => {},
      },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      triggerPipeline,
    });
    client.launch();
    const error = new Error('render failed');
    reportReactError(error, { getClient: () => client as never, componentStack: COMPONENT_STACK });
    await client.flush();
    expect(sent).toHaveLength(1);
    const { report } = sent[0] as ReportingRequest;
    let last = report.crash?.exception_type === 'error' ? report.crash.exception : undefined;
    while (last?.cause !== undefined) last = last.cause;
    expect(last?.reason).toBe(`React component stack:${COMPONENT_STACK}`);
    expect(last?.display_only).toBe(true);
    expect(report.description).toContain(`Caused by: React component stack:${COMPONENT_STACK}`);
    await client.stop();
  });

  it('a SECOND copy of the core build (two installs, or the ESM and CJS builds) sees the same registry', async () => {
    const copy = (await import(/* @vite-ignore */ `${coreDist}?second-copy`)) as typeof core;
    expect(copy.buildCrashJson).not.toBe(core.buildCrashJson); // really another module instance
    const error = new Error('boom');
    linkComponentStack(error, COMPONENT_STACK);
    expect(copy.displayOnlyContextOf(error)?.stack).toBe(
      `React component stack:${COMPONENT_STACK}`,
    );
    const frame = { function: 'wrap', file: 'https://app.test/b.js', line: 1, column: 2 };
    copy.markSdkFrames([frame]);
    expect(core.isUserFrame(frame)).toBe(false);
  });
});

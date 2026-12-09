import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Bundle,
  createFileChunkBackend,
  createReportingRequest,
  type StoredEntry,
  type UploadResult,
} from '@bugsee/core';
import { createFsChunkStorage, ensureDir, writeFileSecure } from '@bugsee/node-utils';
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { recoverInstances } from './recover-instances';

// What a real filesystem cannot be made to do on demand: a full disk (ENOSPC) for the marker store's atomic re-store of a legacy marker,
// while the rest of the dead sibling's subtree reads fine. The REAL `recoverInstances`, marker store and chunk backend run around it.
// The module is named by its path (a string: tsc never resolves it) because the marker store imports it relatively, inside node-utils.
const disk = vi.hoisted(() => ({
  full: false,
  enospc: Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
}));
vi.mock('../../node-utils/src/fs-storage', async (importOriginal) => {
  const real = await importOriginal<{ writeFileAtomic: (...args: unknown[]) => void }>();
  return {
    ...real,
    writeFileAtomic: (...args: unknown[]): void => {
      if (disk.full) throw disk.enospc;
      real.writeFileAtomic(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  disk.full = false;
});

const env: EnvironmentEnvelope = {
  platform: { type: 'node', version: '1' },
  runtime: { type: 'node', version: '' },
  sdk: { version: '0', type: 'javascript' },
};
const clock = { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 };
const context = () => ({ appToken: 'tok', environment: env, clock, fileName: () => 'b.zip' });

/** A DEAD sibling (an owner pid that is gone) whose one incident is a closed generation and a marker under a LEGACY file name. */
function seedLegacyIncident(): { dataDir: string; incidents: string } {
  const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-ri-enospc-'));
  dirs.push(dataDir);
  const sub = '9-9-dead';
  ensureDir(join(dataDir, sub));
  writeFileSecure(
    join(dataDir, sub, 'owner.json'),
    JSON.stringify({ instanceId: sub, pid: 999_999, threadId: 0, startedAt: 1, version: '0' }),
  );
  const backend = createFileChunkBackend(createFsChunkStorage(join(dataDir, sub, 'capture')), {
    generation: 500,
    cleanOtherGenerations: false,
  });
  backend.openPart({ generation: 500, number: 0 }, 500);
  backend.appendEntry({ generation: 500, number: 0 }, {
    type: 'log',
    timestamp: 1,
    serialized: JSON.stringify({ timestamp: 1, data: 'order 42' }),
  } as StoredEntry);
  backend.closePart({ generation: 500, number: 0 }, 600, 0);
  const incidents = join(dataDir, sub, 'incidents');
  ensureDir(incidents);
  // origin/main named the file after whatever id a `before` returned: no plain token, so the store re-stores it under a fresh key.
  writeFileSync(
    join(incidents, 'order:42.marker'),
    JSON.stringify({
      generation: 500,
      request: createReportingRequest({
        source: { type: 'crash' },
        id: 'order:42',
        summary: 'order 42',
      }),
      attributes: {},
      userIdentifier: null,
    }),
  );
  return { dataDir, incidents };
}

it('a dead sibling legacy marker whose re-store fails (ENOSPC) is still recovered ONCE, then its old file and the subtree go', async () => {
  const { dataDir } = seedLegacyIncident();
  disk.full = true;
  const bundles: Bundle[] = [];
  const errors: unknown[] = [];
  await recoverInstances({
    dataDir,
    ownInstanceId: '1-0-live',
    uploadPipeline: {
      enqueue: (bundle: Bundle): Promise<UploadResult> => {
        bundles.push(bundle);
        return Promise.resolve({ ok: true });
      },
      flush: () => Promise.resolve(true),
      drop: () => {},
    },
    context,
    onError: (e) => errors.push(e),
  });
  expect(bundles.map((b) => b.request.summary)).toEqual(['order 42']);
  expect(errors).toContain(disk.enospc); // told
  expect(existsSync(join(dataDir, '9-9-dead'))).toBe(false); // delivered: the old file went with its fresh key, then the subtree
});

it('one whose upload is not confirmed KEEPS the old file (and the subtree) for the next launch', async () => {
  const { dataDir, incidents } = seedLegacyIncident();
  disk.full = true;
  await recoverInstances({
    dataDir,
    ownInstanceId: '1-0-live',
    uploadPipeline: {
      enqueue: (): Promise<UploadResult> => Promise.resolve({ ok: false }),
      flush: () => Promise.resolve(true),
      drop: () => {},
    },
    context,
    onError: () => {},
  });
  expect(readdirSync(incidents)).toEqual(['order:42.marker']);
});

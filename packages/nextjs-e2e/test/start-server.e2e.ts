import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freePort, startServer } from './support/start-server';

// The helper the `next start` e2e tests use (#307): they used to pick a RANDOM port in the OS ephemeral range (so an
// unrelated connection could own it), ignored the child's output (so a crashed `next start` read as "never answered"),
// and gave up after a fixed 30 s. These tests pin the behaviour with a fake node server instead of a real Next.
const serve = (port: number, delayMs = 0): string[] => [
  '-e',
  `setTimeout(() => require('http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1'), ${delayMs});`,
];
const base = { command: process.execPath, cwd: process.cwd(), env: process.env };

describe('startServer', () => {
  it('is not fooled by another server that took the chosen port (Cursor P2)', async () => {
    const impostors: ReturnType<typeof createHttpServer>[] = [];
    const ports: number[] = [];
    const server = await startServer({
      ...base,
      readyPattern: /listening/,
      args: (port) => {
        ports.push(port);
        if (ports.length === 1) {
          // an unrelated listener grabs the port between freePort() and the child's bind, and answers HTTP
          const impostor = createHttpServer((_q, s) => s.end('impostor')).listen(port, '127.0.0.1');
          impostors.push(impostor);
        }
        return [
          '-e',
          `setTimeout(() => { const s = require('http').createServer((q, r) => r.end('ok')); s.on('error', () => { console.error('Error: listen EADDRINUSE'); process.exit(1); }); s.listen(${port}, '127.0.0.1', () => console.log('listening')); }, 600);`,
        ];
      },
    });
    try {
      expect(ports).toHaveLength(2);
      expect(server.port).toBe(ports[1]);
      expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe('ok');
    } finally {
      await server.stop();
      for (const i of impostors) i.close();
    }
  });

  it('waits for the readiness line before resolving, and awaits the child on stop', async () => {
    const started = Date.now();
    const server = await startServer({
      ...base,
      readyPattern: /ready-now/,
      args: (port) => [
        '-e',
        `require('http').createServer((q, r) => r.end('ok')).listen(${port}, '127.0.0.1'); setTimeout(() => console.log('ready-now'), 1500);`,
      ],
    });
    const pid = server.pid;
    try {
      expect(Date.now() - started).toBeGreaterThanOrEqual(1400); // it answered HTTP at once; the pattern held it back
    } finally {
      await server.stop();
    }
    expect(() => process.kill(pid, 0)).toThrow(); // gone by the time stop() resolved
  });

  it('hands out a port that can be bound right away', async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const probe = createServer().listen(port, '127.0.0.1');
    await new Promise((r) => probe.once('listening', r));
    probe.close();
  });

  it('resolves once the server answers, even when it takes longer than a fixed short wait', async () => {
    const server = await startServer({ ...base, args: (port) => serve(port, 1500) });
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it('retries on a new port when the chosen one was taken (EADDRINUSE)', async () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'start-server-')), 'tried');
    const ports: number[] = [];
    const server = await startServer({
      ...base,
      args: (port) => {
        ports.push(port);
        return [
          '-e',
          `const fs = require('fs'); if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); console.error('Error: listen EADDRINUSE: address already in use'); process.exit(1); } require('http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1');`,
        ];
      },
    });
    try {
      expect(existsSync(marker)).toBe(true);
      expect(ports).toHaveLength(2);
      expect(server.port).toBe(ports[1]);
      expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it('fails fast with the child output when it crashes for any other reason', async () => {
    const started = Date.now();
    await expect(
      startServer({
        ...base,
        args: () => ['-e', `console.error('boom: bad config'); process.exit(3);`],
      }),
    ).rejects.toThrow(/exited with code 3[\s\S]*boom: bad config/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('gives up after the attempts when EADDRINUSE keeps happening', async () => {
    let calls = 0;
    await expect(
      startServer({
        ...base,
        attempts: 2,
        args: () => {
          calls++;
          return ['-e', `console.error('EADDRINUSE'); process.exit(1);`];
        },
      }),
    ).rejects.toThrow(/EADDRINUSE/);
    expect(calls).toBe(2);
  });

  it('reports a server that never answers, with its output, and kills it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'start-server-'));
    const pidFile = join(dir, 'pid');
    writeFileSync(pidFile, '');
    await expect(
      startServer({
        ...base,
        deadlineMs: 4000,
        args: () => [
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('starting up...'); setInterval(() => {}, 1000);`,
        ],
      }),
    ).rejects.toThrow(/never answered within 4000 ms[\s\S]*starting up\.\.\./);
    const pid = Number((await import('node:fs')).readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 500));
    expect(() => process.kill(pid, 0)).toThrow(); // gone
  });
});

import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';

/** A port the OS says is free right now (bound to 0, read back, released). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export interface StartServerOptions {
  command: string;
  /** The arguments for a given port. */
  args: (port: number) => string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** How long the server may take to answer. Generous: a loaded shared runner starts `next start` slowly. */
  deadlineMs?: number;
  /** Ports to try when the chosen one is grabbed between being picked and being bound (EADDRINUSE). */
  attempts?: number;
  /**
   * Text THIS child prints once it is serving (Next: "Ready"). An HTTP answer alone cannot tell the child from an unrelated
   * listener that took the port between `freePort()` and the child's bind, so when given, readiness needs both.
   */
  readyPattern?: RegExp;
}

export interface StartedServer {
  port: number;
  /** Everything the child wrote to stdout/stderr so far. */
  output: () => string;
  pid: number;
  /** Kills the child and resolves once it has exited. */
  stop: () => Promise<void>;
}

const answers = async (port: number): Promise<boolean> => {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    return true; // any HTTP answer, whatever the status: the server is up
  } catch {
    return false;
  }
};

/**
 * Start a server child on an OS-assigned free port and resolve once it answers HTTP.
 *
 * Replaces the old inline pattern (random port in the OS ephemeral range, `stdio: 'ignore'`, a fixed 60 x 500 ms poll),
 * whose failure was always the same opaque "next start never answered": a port an unrelated connection already owned,
 * a crash nobody could see, or a slow start on a loaded runner were indistinguishable. Here an early exit fails
 * immediately WITH the child's output, EADDRINUSE retries on another port, and a server that is merely slow gets a
 * generous deadline whose failure message carries the output.
 */
export async function startServer(options: StartServerOptions): Promise<StartedServer> {
  const { command, args, cwd, env, deadlineMs = 120_000, attempts = 3, readyPattern } = options;
  let lastOutput = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const port = await freePort();
    let output = '';
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const child: ChildProcess = spawn(command, args(port), {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => {
      output += String(d);
    });
    child.stderr?.on('data', (d) => {
      output += String(d);
    });
    // 'close' (not 'exit'): it fires only after the stdio pipes have ended, so `output` is complete when we look at it
    child.once('close', (code, signal) => {
      exit = { code, signal };
    });
    const stop = async (): Promise<void> => {
      if (exit) return;
      const closed = new Promise<void>((r) => child.once('close', () => r()));
      child.kill('SIGKILL');
      await closed;
    };

    const deadline = Date.now() + deadlineMs;
    while (!exit && Date.now() < deadline) {
      if ((!readyPattern || readyPattern.test(output)) && (await answers(port)) && !exit) {
        return { port, pid: child.pid as number, output: () => output, stop };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!exit) {
      await stop();
      throw new Error(`server never answered within ${deadlineMs} ms on port ${port}\n${output}`);
    }
    lastOutput = output;
    if (/EADDRINUSE/.test(output) && attempt < attempts) continue;
    throw new Error(
      `server exited with code ${exit.code}${exit.signal ? ` (${exit.signal})` : ''} before answering on port ${port}\n${output}`,
    );
  }
  /* v8 ignore next -- unreachable: the loop above always returns or throws */
  throw new Error(`server did not start\n${lastOutput}`);
}

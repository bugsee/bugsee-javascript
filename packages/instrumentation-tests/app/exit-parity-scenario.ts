// One process that ends through a fatal event, with or without the SDK: exit-parity.e2e.ts compares the two exit codes, and what
// a `see` listener was given.
// With `worker` all of that happens in a worker thread, and the parent says what it saw of it (`listens`).
// Arguments: `none` | `node` | `bun` (which SDK to launch), the scenario, and the data directory.
import { createRequire } from 'node:module';
import process from 'node:process';
import { isMainThread, Worker } from 'node:worker_threads';

const [sdk, scenario, dataDir] = process.argv.slice(2) as [string, string, string];

const has = (part: string): boolean => scenario.split('+').includes(part);

/** The thread around the one that dies: with no listener of its own, an `error` from the worker ends the process. */
function parent(): void {
  const worker = new Worker(new URL(import.meta.url), { argv: [sdk, scenario, dataDir] });
  if (!has('listens')) return;
  worker.on('error', (error: unknown) => {
    const { name, code, message } = (error ?? {}) as Record<string, unknown>;
    const what = `${typeof error} ${String(name)} ${String(code)} ${String(message ?? error)}`;
    process.stdout.write(`seen parent error ${what.split('\n')[0]}\n`);
  });
  worker.on('exit', (code) => process.stdout.write(`seen parent exit ${code}\n`));
}

async function main(): Promise<void> {
  if (has('worker') && isMainThread) return parent();
  if (sdk !== 'none') {
    const { launch } = sdk === 'bun' ? await import('@bugsee/bun') : await import('@bugsee/node');
    launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1', // nothing listens: the report cannot be delivered
      dataDir,
      shutdownTimeoutMs: 500,
      onError: () => {},
    });
  }
  const rejects = has('reject');
  if (has('own')) process.on(rejects ? 'unhandledRejection' : 'uncaughtException', () => {});
  if (has('code3')) process.exitCode = 3;
  // A host that survives through its uncaughtException listener, and says by its exit code that the listener ran.
  if (has('caught')) process.on('uncaughtException', () => (process.exitCode = 5));
  // The application leaves with success right after the fatal event, while the SDK is still flushing.
  if (has('exit0')) setTimeout(() => process.exit(0), 130);
  // `alive`: something else keeps the loop running; it ends the process with 7 if nothing else does.
  if (has('alive')) setTimeout(() => process.exit(7), 2_000);
  // Survives through the capture callback, which the runtime prefers to the listeners.
  if (has('capture')) {
    process.setUncaughtExceptionCaptureCallback(() => {
      process.exitCode = 5;
    });
  }
  // A host listener that throws, and one added with `once`.
  if (has('rethrow')) {
    process.on('uncaughtException', () => {
      throw new Error('the handler failed');
    });
  }
  // A host that says what it was handed, and survives.
  if (has('see')) {
    process.on('uncaughtException', (error: unknown, origin) => {
      const { name, code } = (error ?? {}) as { name?: string; code?: string };
      process.stdout.write(`seen ${origin} ${String(name)} ${String(code)}\n`);
      process.exitCode = 5;
    });
  }
  // An `exit` listener that would change the code, were it run.
  if (has('onexit')) process.on('exit', () => (process.exitCode = 9));
  // A listener that reads the error without looking: a reason handed over raw would make it throw.
  if (has('reads')) {
    process.on('uncaughtException', (error: Error) => (process.exitCode = error.message ? 5 : 6));
  }
  // Loads node:domain, which adds an `uncaughtException` listener of its own once there is any other.
  if (has('domain')) createRequire(import.meta.url)('node:domain');
  if (has('once')) process.once('uncaughtException', () => (process.exitCode = 5));
  process.stdout.write('armed\n'); // the test requires it: a child that never got here compares nothing
  setTimeout(() => {
    const reason = has('null') ? null : has('string') ? 'rejected' : new Error('rejected');
    if (rejects) void Promise.reject(reason);
    else throw has('string') ? 'thrown' : new Error('thrown');
  }, 30);
}

void main();

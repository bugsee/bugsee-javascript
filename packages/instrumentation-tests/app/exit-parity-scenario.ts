// One process that ends through a fatal event, with or without the SDK: exit-parity.e2e.ts compares the two exit codes.
// Arguments: `none` | `node` | `bun` (which SDK to launch), the scenario, and the data directory.
import process from 'node:process';

const [sdk, scenario, dataDir] = process.argv.slice(2) as [string, string, string];

async function main(): Promise<void> {
  if (sdk !== 'none') {
    const { launch } = sdk === 'bun' ? await import('@bugsee/bun') : await import('@bugsee/node');
    launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1', // nothing listens: the report cannot be delivered
      dataDir,
      shutdownTimeoutMs: 500,
      onError: () => {},
    });
  }
  const has = (part: string): boolean => scenario.split('+').includes(part);
  const rejects = has('reject');
  if (has('own')) process.on(rejects ? 'unhandledRejection' : 'uncaughtException', () => {});
  if (has('code3')) process.exitCode = 3;
  // A host that survives through its uncaughtException listener, and says by its exit code that the listener ran.
  if (has('caught')) process.on('uncaughtException', () => (process.exitCode = 5));
  // The application leaves with success right after the fatal event, while the SDK is still flushing.
  if (has('exit0')) setTimeout(() => process.exit(0), 130);
  // `alive`: something else keeps the loop running; it ends the process with 7 if nothing else does.
  if (has('alive')) setTimeout(() => process.exit(7), 2_000);
  setTimeout(() => {
    if (rejects) void Promise.reject(new Error('rejected'));
    else throw new Error('thrown');
  }, 30);
}

void main();

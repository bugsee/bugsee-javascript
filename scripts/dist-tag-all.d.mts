export function validTagName(tag: unknown): boolean;
export function compareVersions(a: string | undefined, b: string | undefined): number | undefined;
export function plan(input: {
  version: string;
  onRegistry: boolean;
  current: string;
  allowDowngrade?: boolean;
}): 'missing' | 'skip' | 'downgrade' | 'move';
export function tagAll(options: {
  tag: string | undefined;
  dryRun: boolean;
  allowDowngrade?: boolean;
  packages: Array<{ name: string; version: string }>;
  npm(args: string[]): string;
  log(text: string): void;
  error(text: string): void;
  sleep?(ms: number): void;
  maxWaitMs?: number;
  pollMs?: number;
}): number;

export function validTagName(tag: unknown): boolean;
export function plan(input: {
  version: string;
  onRegistry: boolean;
  current: string;
}): 'missing' | 'skip' | 'move';
export function tagAll(options: {
  tag: string | undefined;
  dryRun: boolean;
  packages: Array<{ name: string; version: string }>;
  npm(args: string[]): string;
  log(text: string): void;
  error(text: string): void;
}): number;

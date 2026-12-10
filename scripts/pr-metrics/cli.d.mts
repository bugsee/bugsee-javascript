export interface CliIo {
  log(text: string): void;
  error(text: string): void;
}
export function run(argv: string[], io?: CliIo): number;

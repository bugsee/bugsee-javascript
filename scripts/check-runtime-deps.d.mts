export function runtimeBugseeImports(source: string): Set<string>;
export function check(workspace?: string): string[];

export interface ReportIo {
  log(text: string): void;
  error(text: string): void;
}
export function report(errors: string[], io?: ReportIo): number;

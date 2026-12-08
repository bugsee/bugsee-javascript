export function inlinedPackages(
  mapPath: string,
  sources: unknown[],
  ownDir: string,
  packagesDir: string,
): string[];
export function check(packagesDir?: string): { errors: string[]; scanned: number };

export interface ReportIo {
  log(text: string): void;
  error(text: string): void;
}
export function report(result: { errors: string[]; scanned: number }, io?: ReportIo): number;

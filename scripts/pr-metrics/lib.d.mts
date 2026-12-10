export interface CoverageMetric {
  covered: number;
  total: number;
}
export type CoverageMetricName = 'statements' | 'branches' | 'functions' | 'lines';
export type PackageCoverage = Record<CoverageMetricName, CoverageMetric>;
export interface CoverageReport {
  packages: Record<string, PackageCoverage>;
}
export interface PackageSize {
  files: number;
  raw: number;
  gzip: number;
}
export interface SizeReport {
  packages: Record<string, PackageSize>;
}
export interface Metrics {
  coverage?: CoverageReport;
  size?: SizeReport;
}

export const MARKER: string;
export const COVERAGE_METRICS: readonly CoverageMetricName[];
export const COVERAGE_GATE: Record<CoverageMetricName, number>;
export function summarizeIstanbul(coverageFinal: Record<string, unknown>): PackageCoverage;
export function collectCoverage(root: string): CoverageReport;
export function collectSizes(root: string): SizeReport;
export function sanitizeCoverage(input: unknown): CoverageReport;
export function sanitizeSizes(input: unknown): SizeReport;
export function mergeMetrics<T extends { packages: Record<string, unknown> }>(files: T[]): T;
export function percent(metric: CoverageMetric): number;
export function totalCoverage(coverage: CoverageReport): PackageCoverage;
export function totalSizes(sizes: SizeReport): PackageSize;
export function formatBytes(bytes: number): string;
export function formatBytesDelta(head: number, base: number): string;
export function formatPointDelta(head: number, base: number | undefined): string;
export function renderComment(input: {
  head: Metrics;
  base?: Metrics | null;
  headSha?: string;
  baseSha?: string;
  runUrl?: string;
}): string;

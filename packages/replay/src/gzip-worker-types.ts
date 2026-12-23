/** One report's gzip stream running in the worker. */
export interface GzipJob {
  /** Post one batch of serialized text (in order). Never throws: a failure surfaces from `finish`. */
  push(text: string): void;
  /** No more text: resolves with the gzip chunks. REJECTS when the worker failed, crashed or timed out: the caller encodes the report itself. */
  finish(): Promise<Uint8Array[]>;
  /** Drop the job without finishing it (the bundle build failed). Never throws. */
  abort(): void;
}

/** The optional off-thread gzip (see `gzip-worker.ts`). */
export interface GzipWorker {
  /** A job, or `undefined` when the worker cannot take one right now (still starting, unsupported, failed, stopped): gzip on the main thread. */
  begin(): GzipJob | undefined;
}

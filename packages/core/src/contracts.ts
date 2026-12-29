import type { BugseeOptionTypes, FileType } from '@bugsee/protocol';
import { serviceToken } from '@bugsee/service';
import type { ReportingRequest } from './reporting';

// The Interceptor contract now lives in @bugsee/trackers (the tracker layer is built on it); core re-exports the identical type.
export type { Interceptor } from '@bugsee/trackers';

// The Android-derived extension contracts. Sources (Interceptor / adapters via
// OperationDispatcher) emit to hubs; consumers (CaptureProvider / DetectionProvider) and feature
// modules (Extension) plug in through these seams. Type-only; validated by contracts.test-d.ts.
//
// Operation / OperationObserver are unspecified in the design, so they get MINIMAL cross-runtime base
// shapes (adapters refine them), matching the InputEvent approach. Detection submits a
// ReportingRequest (Android parity, reporting.ts) rather than a lightweight hint.

/**
 * A build-injected / framework-adapter operation (DB, HTTP, file, …) fed in via OperationDispatcher
 * for APM and custom observers to consume. Minimal base; adapters refine `data`.
 */
export interface Operation {
  /** Operation kind, e.g. 'http' | 'db' | 'file' (adapter-defined). */
  type: string;
  /** Wall-clock start time in unix-ms. */
  timestamp: number;
  /** Optional human-readable description. */
  description?: string;
  /** Adapter-specific payload. */
  data?: Record<string, unknown>;
}

export type OperationObserver = (operation: Operation) => void;

/** Bridge for external libs / build-time injection; fans out operations to its own observers. */
export interface OperationDispatcher {
  /** Subscribe an observer; returns an unsubscribe function. */
  registerObserver(observer: OperationObserver): () => void;
  /** Feed in an operation (called by middleware / injected code). */
  onOperation(operation: Operation): void;
}

/**
 * A single captured item (Android BugseeCaptureDataEntry parity). It carries its file type, a
 * timestamp and the structured payload, AND owns its serialization: serialize() produces the stored
 * string form; deserialize() populates THIS (freshly-created) entry from that form (Android-style
 * instance deserialize, mutating `this`). Concrete entry types implement their own format — see
 * CaptureDataEntryBase for the default JSON entry.
 */
export interface CaptureDataEntry {
  /** Which bundle file this entry contributes to. */
  readonly type: FileType;
  /** Wall-clock unix-ms; used for ordering and time bounds. */
  timestamp: number;
  /** The structured payload (what lands in the bundle file). */
  data: unknown;
  /** True for the first record of a self-contained base (see `StoredEntry.anchor`). Absent = false. */
  readonly anchor?: boolean;
  /** The visual source the record came from (see `StoredEntry.lane`). Absent = the unkeyed source. */
  lane?: string;
  /** Serialize this entry to its stored string form. */
  serialize(): string;
  /** Populate this entry from its stored string form (mutates `this`; Android instance deserialize). */
  deserialize(serialized: string): void;
}

/** Creates an empty entry of a given file type for the exporter to deserialize into. */
export type CaptureEntryFactory = (type: FileType) => CaptureDataEntry;

/** A serialized entry as persisted by the store (entry.serialize() output + out-of-band routing/time). */
export interface StoredEntry {
  /** Which bundle file this record belongs to. */
  type: FileType;
  /** Wall-clock unix-ms, kept out-of-band so ordering/time-bounds need no deserialize. */
  timestamp: number;
  /** The entry's serialized string form. */
  serialized: string;
  /**
   * The record opens a self-contained base that later records of its type depend on (rrweb's Meta before its
   * FullSnapshot). Out-of-band for the same reason as `timestamp`: the store must act on it without
   * deserializing. Time eviction keeps the newest anchored part at or before the window start so a replay never
   * begins with changes to a page it has no snapshot of. Absent = an ordinary record.
   */
  anchor?: boolean;
  /**
   * Tenant/owner key for store partitioning, kept out-of-band for the same reason as `timestamp` — a store
   * must route on it without deserializing. Set from the active `RequestContext.owner`; `undefined` on the
   * single-tenant path, where partitioning is a no-op.
   *
   * Exists because Durable Objects for different tenants share one isolate, one client and one capture ring
   */
  owner?: string;
  /**
   * The visual SOURCE this record belongs to (Electron main: the id of the window whose recorder produced it), kept
   * out-of-band like `timestamp`. Each source has its own visual lane: its own bases, eviction and reset, and its own
   * member in the bundle. Absent = the single unkeyed source (every runtime with one screen). Only the visual types
   * (`replay`, `video`) are routed on it.
   */
  lane?: string;
}

/**
 * The live, partitioned capture store (Android CapturePartManager paradigm). Records are routed into
 * the current 1-second PART; `tick(nowMs)` rotates the current part and evicts parts outside the
 * recording window (so the live store is always ~the last maxRecordingTime seconds); `snapshot()`
 * freezes the current in-window records into a CaptureSnapshot for export, divorced from the rolling
 * window — capture keeps writing + GC'ing while the snapshot is read, then released. Runtime-specific:
 * in-memory (lambda/edge), on disk (Node/Bun via chunk-dirs), IndexedDB (browser). `add` is
 * fire-and-forget — it must never block or throw the capture path.
 */
export interface CaptureStore {
  /** Route a serialized record into the current part. Non-blocking; failures are the store's concern. */
  add(record: StoredEntry): void;
  /**
   * Close the current part, open a new one, and evict parts outside the recording window. Called
   * ~every second with the current wall-clock ms (driven by the Client; edge/lambda may skip it).
   */
  tick(nowMs: number): void;
  /**
   * `false` on a store that keeps nothing to rotate or evict: the Client then starts no tick interval for it, so an idle page is
   * not woken every second. Absent (every other store) = ticked as usual. Read at each launch.
   */
  readonly needsTick?: false;
  /**
   * Freeze the current in-window records into a snapshot for export; the live store keeps rolling.
   *
   * `options.owner` scopes the snapshot to ONE tenant. Stores that do not partition may ignore it; the
   * partitioned store uses it to keep one Durable Object's incident bundle free of every other tenant's
   * capture.
   */
  snapshot(options?: { owner?: string }): CaptureSnapshot;
  /**
   * The visual source `lane` will produce nothing more (its window closed). Optional: only a store with visual lanes has
   * it. The lane is NOT dropped at once (what it captured inside the recording window is part of the report); it goes once
   * none of its data is inside the window. A record for the lane afterwards revives it.
   */
  retireLane?(lane: string): void;
  /** Discard all live records. */
  clear(): void;
  /**
   * Commit everything captured so far. Optional, and present only on stores whose backing
   * write is DEFERRED — an in-memory store has nothing pending, and a store that advertised a no-op flush
   * would turn `store.flush?.()` from a real question into a meaningless one.
   *
   * Called by a platform at the last moment it is reliably alive: Node's `'exit'`/signal hooks, the
   * browser's `pagehide`/`visibilitychange`→hidden.
   */
  flush?(): Promise<void>;
}

// Service token for the capture store: core owns the contract; the platform supplies the impl (in-memory
// / file / IndexedDB) and the client registers the resolved store, resolvable process-wide.
export const CaptureStoreToken = serviceToken<CaptureStore>('captureStore');

/**
 * A frozen, read-once view of captured records (Android snapshot parity), divorced from the live
 * store's rolling window so capture continues during export. Read it (stream one-by-one, or drainAll
 * grouped by file type), then release() to delete its frozen copy once the bundle is built.
 */
export interface CaptureSnapshot {
  /** Stream the snapshot's records one-by-one (oldest-to-newest across parts). */
  stream(): AsyncIterableIterator<StoredEntry>;
  /** Read all snapshot records grouped by file type. */
  drainAll(): Promise<Map<FileType, StoredEntry[]>>;
  /** Delete the snapshot's frozen copy; called after the bundle is built. */
  release(): void;
  /**
   * Optional: stop holding the snapshot's parts against eviction while its read is still running. Used when a read
   * is left to finish in the background (its data is discarded): an evicted part is then deleted at once instead of
   * waiting for a read that may take up to the backstop. A later `release()` is still needed and still safe.
   */
  unpin?(): void;
  /**
   * Optional: what this snapshot can serve WITHOUT touching the durable medium: records still queued for it, or whose
   * write was refused. A reader that finds the medium unreadable (or hung) serves this instead of nothing.
   */
  inMemory?(): Map<FileType, StoredEntry[]>;
  /**
   * Optional: the time range this snapshot is meant to cover, fixed when it was taken (Android's `timeRange`): the
   * recording window ending now, clipped to when the store started recording. It comes from the store's own window and
   * part index, never from the records, so an export can state the report's start without a pre-scan. Absent when the
   * store cannot say (the exporter then falls back to the earliest record).
   */
  timeRange?(): { readonly start: number; readonly end: number };
}

/**
 * The single data adapter every provider feeds (Android BugseeCaptureAggregator parity). Data flows
 * ONE direction: accept an entry → transform (entry.serialize()) → route the record to the
 * CaptureStore. Read-back is deliberately NOT here — it belongs to CaptureExporter.
 */
export interface CaptureAggregator {
  /** Accept one entry: serialize it and route the record to the store. */
  addEntry(entry: CaptureDataEntry): void;
  /** Accept many entries. */
  addEntries(entries: readonly CaptureDataEntry[]): void;
  /** Drop all stored records. */
  clear(): void;
}

/**
 * Reads captured data back for export (Android CaptureExporter parity). Internally it takes a
 * CaptureSnapshot of the store, deserializes its records (via a per-type CaptureEntryFactory) and
 * returns them streaming (one-by-one) or all-at-once (grouped by file type), then releases the
 * snapshot — the live store keeps rolling throughout (no drain-on-read).
 */
/** The exporter's entry stream, plus the time range of the snapshot it reads (see {@link CaptureSnapshot.timeRange}). */
export interface CaptureEntryStream extends AsyncIterableIterator<CaptureDataEntry> {
  readonly timeRange?: { readonly start: number; readonly end: number };
}

export interface CaptureExporter {
  /** Snapshot the store, stream deserialized entries one-by-one, then release the snapshot.
   *  `options.owner` scopes the export to one tenant (see CaptureStore.snapshot). */
  stream(options?: { owner?: string }): CaptureEntryStream;
  /** Snapshot the store, read + deserialize all entries grouped by file type, then release.
   *  `options.owner` scopes the export to one tenant (see CaptureStore.snapshot). */
  drain(options?: { owner?: string }): Promise<Map<FileType, CaptureDataEntry[]>>;
}

/**
 * The capture-pipeline dependencies a CaptureProvider needs for its whole lifetime (Android
 * BugseeCaptureDataProviderInit parity): the operation bridge and the aggregator it pushes entries
 * to. Supplied ONCE via {@link CaptureProvider.init} at registration — NOT at start — so
 * start(options) is free to (re)configure behavior per launch without re-wiring deps. Source events
 * arrive by subscribing to interceptors directly (there is no hub), so a provider is wired to its
 * source(s) separately. Deliberately a subset of {@link Client} that EXCLUDES the registration seams.
 */
export interface CaptureProviderInit {
  /** Operation bridge for adapters/build injection. */
  readonly operations: OperationDispatcher;
  /** The single data adapter the provider pushes captured entries to. */
  readonly captureAggregator: CaptureAggregator;
}

/**
 * A read-only launch-options bag (Android OptionsContainer parity) passed to start(options) so a
 * component (re)configures its behavior per launch — e.g. network body-size limits, log level —
 * rather than re-initializing its dependencies. `get` returns the configured value, or the caller's
 * `fallback` when the key is absent; `has` reports presence. (Forward-compatible: keys/values become
 * `keyof BugseeOptions` once options.ts lands.)
 */
export interface OptionsContainer {
  /** Read a launch option by key, falling back to `fallback` when the key is absent. */
  get<T>(key: string, fallback: T): T;
  /** Whether a launch option is present. */
  has(key: string): boolean;
}

/**
 * The canonical launch-option identifier that gates a provider — a `BugseeOption.*` value (or an
 * extension's `*Option.*`, declaration-merged into `@bugsee/protocol`'s `BugseeOptionTypes`). Typed
 * as a literal union over the known identifiers for editor autocomplete + self-documentation, yet
 * still accepts any string: production providers assign a typed `BugseeOption` constant (so the
 * identifier is already checked at the source), and the coordinator resolves it by a runtime string
 * lookup in the option gate — so extension/platform-defined identifiers plug in without coupling this
 * core contract to a closed, per-compilation-unit key union.
 */
export type ControllingOption = keyof BugseeOptionTypes | (string & Record<never, never>);

/**
 * Capture-pipeline data source, Android BugseeCaptureDataProvider parity. Lifecycle splits
 * dependency wiring from per-launch configuration:
 * - init(init): ONCE at registration — capture the pipeline deps (hubs/operations/aggregator).
 * - start(options): per launch — (re)configure from launch options, subscribe to its hub, and
 *   filter+sanitize each event into a CaptureDataEntry pushed to the aggregator. May be cycled
 *   (stop→start) across launches without re-init.
 * - stop(): unsubscribe / release hooks (the subscription, not a detached aggregator, is the gate).
 *
 * NB: this follows Android (works on CaptureDataEntry objects), not an earlier design sketch's
 * per-provider `wireFileType`/`filename`/`serialize`. File type lives on CaptureDataEntry.type and
 * serialization lives on the entry itself (serialize/deserialize).
 */
export interface CaptureProvider {
  /** Component id (Android @BugseeCaptureComponentName). */
  name: string;
  /** The launch option that gates this provider; when its option is false, the provider is skipped. */
  controllingOption?: ControllingOption;
  /** One-time: receive the capture-pipeline dependencies (Android constructor-init). */
  init(init: CaptureProviderInit): void;
  /** (Re)configure from launch options and begin capturing; may be cycled across launches. */
  start(options: OptionsContainer): void;
  stop(): void;
  /**
   * Optional: called synchronously right BEFORE a report's capture snapshot is taken, with the wall-clock window that
   * snapshot will cover. A provider whose values are produced by timers or events that a throttled / frozen / backgrounded
   * runtime may not have run (a hidden browser tab) uses it to make the window honest. It may WRITE entries (they land in
   * the snapshot) and/or RETURN entries that ride along with the report as report-time extras: extras are not trimmed by the
   * window, so a value carried to the window start survives however the store rounds its own range. Must not throw into
   * the host.
   */
  prepareSnapshot?(window: SnapshotWindow): void | readonly CaptureDataEntry[];
}

/** The wall-clock span (ms) a report's capture snapshot covers. */
export interface SnapshotWindow {
  readonly start: number;
  readonly end: number;
}

/**
 * Where a detector submits a report. It answers `false` only when the client DROPPED the report (flood control, or a full report
 * queue): the same failure may be reported again later (a detector that reports each failure once must not count it as reported). Any
 * other answer means the report was taken: sent, or filtered out by the application, which is final. The answer is decided
 * SYNCHRONOUSLY: only the literal `false` is a drop, so a thenable (even one that resolves to `false`) counts as taken. Typed `unknown`
 * so a sink that answers nothing (or whatever a one-line arrow returns, such as `Array.prototype.push`'s length) stays a valid sink.
 * @internal
 */
export type DetectionReportSink = (request: ReportingRequest) => unknown;

export interface DetectionProvider {
  name: string;
  /** The launch option that gates this detector; when its option is false, the detector is skipped. */
  controllingOption?: ControllingOption;
  /** On detection, build a ReportingRequest and submit it via `report` (Android parity). */
  start(client: Client, report: DetectionReportSink): void;
  stop(): void;
}

/** Feature module — registers providers, hub listeners, services, buffers, hooks. */
export interface Extension {
  readonly name: string;
  setup(client: Client): void;
  stop(): void;
}

/**
 * The provider/extension-facing kernel surface (registration seams). This is intentionally a
 * MINIMAL subset of the full Client and is grown to the complete public API when the Client
 * implementation lands (task 8). The contracts above pass it to start()/setup().
 */
export interface Client {
  /** Operation bridge for adapters/build injection. */
  readonly operations: OperationDispatcher;
  /** The single data adapter providers push captured entries to. */
  readonly captureAggregator: CaptureAggregator;
  /** Register a capture data source (Android addProvider). */
  addCaptureProvider(provider: CaptureProvider): void;
  /** Register a report trigger. */
  addDetectionProvider(provider: DetectionProvider): void;
}

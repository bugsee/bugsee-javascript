import { ArrayIsArray } from '@bugsee/util';
import type { CaptureAggregator, CaptureDataEntry, CaptureStore } from './contracts';
import {
  type RequestContext,
  type RequestContextIds,
  readContextIds,
  readContextString,
} from './request-context';

// The single data adapter every provider feeds (Android BugseeCaptureAggregator parity).
// Data flows ONE direction: accept an entry → (optionally stamp the active request context) → transform
// (entry.serialize()) → route the serialized record to the configurable CaptureStore (in-memory / disk /
// IndexedDB). Read-back is NOT here — it belongs to the CaptureExporter (capture-exporter.ts).

export interface CaptureAggregatorOptions {
  /**
   * Reads the active request context. When
   * a context is active, each entry's wire payload is stamped with its correlation ids so the recording
   * can later be focused on one request. Absent (default) → no stamping; behavior is byte-identical.
   */
  getContext?: () => RequestContext | undefined;
  /**
   * Failure sink. This is the capture funnel every provider + interceptor feeds SYNCHRONOUSLY (the
   * interceptor runs inside the app's own console.log/fetch). A throw here — a non-serializable payload
   * (circular/BigInt → JSON.stringify), or a store/disk error — must NEVER propagate into the app
   * ("interceptors must not alter app behavior"). It is reported here and the entry is dropped. Default no-op.
   */
  onError?: (error: unknown) => void;
}

export function createCaptureAggregator(
  store: CaptureStore,
  options: CaptureAggregatorOptions = {},
): CaptureAggregator {
  // Stamp the active context's correlation ids onto the entry payload (entry.data is what the bundle emits
  // per file; the wire field names mirror RequestJson.context_id in @bugsee/protocol). Only plain objects
  // can carry the keys; arrays / primitives / null are left untouched.
  //
  // Stamp onto a COPY, never the caller's object: a provider may hand us the very object the source
  // emitter broadcast to all its subscribers (and that app code may still reference), and the correlation
  // ids are an internal concern that must not leak onto it (observe-only, per the principle that "interceptors must not alter app behavior"). We replace entry.data with the stamped copy.
  //
  // Round 20: the context is the application's object, read ONCE per entry and guarded (readContextIds): a field it broke (a throwing
  // accessor, a revoked trace, a contextId that is not a string) is left out of the stamp, never the cause of a lost entry. Untold here:
  // this runs for every entry, and a report made in that context tells it once.
  const stamp = (entry: CaptureDataEntry, ids: RequestContextIds | undefined): void => {
    if (ids === undefined || (ids.contextId === undefined && ids.trace === undefined)) {
      return;
    }
    const data = entry.data;
    if (data === null || typeof data !== 'object' || ArrayIsArray(data)) {
      return;
    }
    const stamped: Record<string, unknown> = { ...(data as Record<string, unknown>) };
    if (ids.contextId !== undefined) stamped.context_id = ids.contextId;
    if (ids.trace !== undefined) {
      stamped.trace_id = ids.trace.traceId;
      stamped.span_id = ids.trace.spanId;
    }
    entry.data = stamped;
  };
  const onError = options.onError ?? ((): void => {});
  /** The active context, or `undefined` when there is none or the provider throws: a broken binding never costs an entry. It is told
   *  ONCE (a custom binding that throws stays loud from launch, never a flood: this runs for every entry). */
  let toldBrokenProvider = false;
  const current = (): unknown => {
    try {
      return options.getContext?.();
    } catch (error) {
      if (!toldBrokenProvider) {
        toldBrokenProvider = true;
        onError(error);
      }
      return undefined;
    }
  };
  const route = (entry: CaptureDataEntry): void => {
    try {
      const context = current();
      stamp(entry, readContextIds(context));
      // The owner is resolved from the SAME context read as the stamp, and passed OUT-OF-BAND so a
      // partitioning store can route without deserializing (contracts.ts StoredEntry.owner). It is
      // deliberately not written into the payload — the wire is unchanged by tenant partitioning.
      const owner = readContextString(context, 'owner');
      store.add({
        type: entry.type,
        timestamp: entry.timestamp,
        serialized: entry.serialize(),
        ...(entry.anchor === true ? { anchor: true } : {}),
        ...(owner !== undefined ? { owner } : {}),
      });
    } catch (error) {
      // Capture must never affect the app: a non-serializable payload or a store/disk error is reported,
      // not propagated into the synchronous interceptor/provider call that fed us. The entry is dropped.
      onError(error);
    }
  };
  return {
    addEntry(entry: CaptureDataEntry): void {
      route(entry);
    },
    addEntries(entries: readonly CaptureDataEntry[]): void {
      for (const entry of entries) {
        route(entry);
      }
    },
    clear(): void {
      store.clear();
    },
  };
}

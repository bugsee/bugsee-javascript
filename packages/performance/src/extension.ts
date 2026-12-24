import {
  type BugseeClient,
  ClockToken,
  type FilterStore,
  FiltersToken,
  resolveFailOnBoolean,
} from '@bugsee/core';
import { describeValue, reportGuarded } from '@bugsee/util';
import type { ActiveSpanStore } from './active-span-store';
import {
  createPerformanceCaptureProvider,
  type PerformanceCaptureProvider,
} from './capture-provider';
import { createPerformanceController, type PerformanceApi } from './controller';
import { stampDeviceIdOnWire } from './device-id-attribute';
import { stampSessionIdOnWire } from './session-id-attribute';
import type { TransactionWire } from './span';
import { applySpanFilter } from './span-filter';
import {
  flattenTransactionAttributes,
  normalizeTransactionAttributes,
} from './transaction-attributes';
import { createTransactionStore, type TransactionStore } from './transaction-store';

// The @bugsee/performance extension shell. There is no addExtension lifecycle on the
// client yet, so the launch / umbrella wires it directly: build it, call setup(client) to register the
// ext('performance') API (the controller, over the injected clock + a shared store), and stop() to tear
// it down. setup takes the FULL BugseeClient (not the core minimal `Client` contract) deliberately — it
// needs getService(ClockToken) + registerExt, which the minimal Client lacks; reconcile when an
// addExtension lifecycle lands (the minimal Client would have to grow those, or Extension.setup widen).
// The active span API + transaction buffering are live now; the web-vitals capture, the bundle
// performance.json emission, and the continuous /v2/performance/transactions upload land in later slices.

declare module '@bugsee/types' {
  interface NameExtensionMapping {
    performance: PerformanceApi;
  }
}

export interface PerformanceExtensionOptions {
  appVersion?: string;
  appBuild?: string;
  /** Stamped as `device_id` on every transaction and span unless the caller already set one. */
  deviceId?: string;
  /**
   * The Bugsee session id, stamped as `session.id` on every transaction root and span (SDK-owned: it
   * replaces an app-set value under that key). A getter, read at finish time: the id is drawn lazily (no random in global scope on
   * edge runtimes). A throw or a non-string/empty result writes nothing and never loses the transaction.
   */
  sessionId?: () => string;
  /** Head sampling decision (built from performanceSampleRate by the launch). Default: sample all. */
  sampler?: () => boolean;
  /** Buffer capacity before FIFO eviction. Default 100. */
  maxTransactions?: number;
  /** Injectable transaction buffer (tests, or a launch that wires its own drains). */
  store?: TransactionStore;
  /**
   * Where the controller's active transaction lives. Default the process-wide single slot (last-started
   * wins) — correct for a browser. A concurrent server passes a per-execution-context store (Node keys
   * it off the AsyncLocalStorage-backed `RequestContext`) so one request never sees another's active
   * transaction.
   */
  activeSpanStore?: ActiveSpanStore;
  /**
   * Internal-error sink, forwarded to the controller. Reports only a store that breaks its
   * must-not-throw contract (R-3) — once per call site, never once per call.
   */
  onError?: (error: unknown) => void;
  /**
   * Run the BUILT-IN span sanitizer — SQL literals replaced, model prompts and bodies redacted,
   * sensitive attribute names removed. Default true. Only boolean `false` turns it off: any other value
   * (`0`, `''`, `'false'`, `null`) keeps it ON and is reported through `onError`.
   *
   * An integrator `setSpanFilter` REPLACES it rather than layering, the same XOR the network sanitizer
   * follows: someone who has written a filter has decided what leaves their process.
   */
  sanitizeSpans?: boolean;
}

export interface PerformanceExtension {
  readonly name: 'performance';
  /** The transaction buffer, exposed so the launch can drain it into the bundle / continuous upload. */
  readonly store: TransactionStore;
  /** Register the ext('performance') API on the (full) client. */
  setup(client: BugseeClient): void;
  /**
   * Record an EXTERNALLY-finished transaction (one that did not go through `startTransaction().finish()`,
   * e.g. the Node `app.start` startup transaction or a consumed OTel span assembled into a
   * transaction). Dual-writes to BOTH sinks — the continuous-upload store AND the incident-bundle capture
   * ring — mirroring what the controller's onFinish does for head-sampled transactions, so these reach
   * `performance.json` too. A no-op on the ring before setup() (the provider does not exist yet).
   */
  recordExternal(transaction: TransactionWire): void;
  /** Tear down (no long-lived resources yet — observers/uploader teardown lands with those slices). */
  stop(): void;
}

export function createPerformanceExtension(
  options: PerformanceExtensionOptions = {},
): PerformanceExtension {
  // The sanitizer PROTECTS: only boolean `false` opts out, any other value keeps it on and is reported.
  const sanitizeSpans = resolveFailOnBoolean(options.sanitizeSpans, true);
  if (options.sanitizeSpans !== undefined && typeof options.sanitizeSpans !== 'boolean') {
    // a throwing or rejecting onError must not break launch
    reportGuarded(
      options.onError,
      new Error(
        `sanitizeSpans must be a boolean (got ${describeValue(options.sanitizeSpans)}); using true`,
      ),
    );
  }
  const store =
    options.store ?? createTransactionStore({ maxTransactions: options.maxTransactions });
  // The `performance` capture provider — routes finished transactions into the capture ring (the bundle's
  // performance.json), alongside the store's continuous /v2 upload. Created in setup() once the client is
  // available; `recordExternal` also feeds it (hence the closure-scoped handle).
  let provider: PerformanceCaptureProvider | undefined;
  // The redaction seam, resolved at setup(). `recordExternal` is documented as callable BEFORE setup,
  // so this stays undefined until then and the filter simply does not run yet — there is no client to
  // have configured one on.
  let filters: FilterStore | undefined;
  const stampDeviceId = (transaction: TransactionWire): TransactionWire =>
    options.deviceId === undefined
      ? transaction
      : stampDeviceIdOnWire(transaction, options.deviceId);
  // Stamped AFTER the span filter, not before: the default sanitizer redacts the key `session.id` (it
  // normalizes to `sessionid`), which would turn the SDK's own correlation id into `<redacted>`.
  const stampSessionId = (transaction: TransactionWire): TransactionWire => {
    if (options.sessionId === undefined) return transaction;
    let id: unknown;
    try {
      id = options.sessionId();
    } catch {
      return transaction;
    }
    return typeof id === 'string' && id !== ''
      ? stampSessionIdOnWire(transaction, id)
      : transaction;
  };
  const filterTransaction = (transaction: TransactionWire): TransactionWire | null => {
    const filtered = applySpanFilter(
      // Bound every attribute FIRST (raw values on the SDK's own spans too), so the redaction walk and any
      // integrator filter only ever see a bounded, cycle-free tree.
      stampDeviceId(normalizeTransactionAttributes(transaction)),
      filters?.span ?? null,
      (error) => filters?.onError(error),
      sanitizeSpans,
    );
    // Redaction saw nested attributes as TREES; whatever survives is flattened to scalars / bounded JSON
    // strings here, the wire boundary, because the attribute model downstream reads scalar values.
    return filtered === null ? null : stampSessionId(flattenTransactionAttributes(filtered));
  };
  return {
    name: 'performance',
    store,
    setup(client) {
      const clock = client.getService(ClockToken);
      filters = client.getService(FiltersToken);
      provider = createPerformanceCaptureProvider();
      const api = createPerformanceController({
        clock,
        store,
        onFinished: (wire) => provider?.record(wire),
        filterTransaction,
        ...(options.appVersion !== undefined ? { appVersion: options.appVersion } : {}),
        ...(options.appBuild !== undefined ? { appBuild: options.appBuild } : {}),
        ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
        ...(options.sampler !== undefined ? { sampler: options.sampler } : {}),
        ...(options.activeSpanStore !== undefined
          ? { activeSpanStore: options.activeSpanStore }
          : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
      });
      client.addCaptureProvider(provider); // started immediately (the client is already launched)
      client.registerExt('performance', api);
    },
    recordExternal(transaction) {
      // Filtered HERE as well as in the controller: this is the path a consumed OpenTelemetry span takes,
      // which is the one that arrives carrying `db.statement`, GenAI prompts and HTTP bodies verbatim.
      const filtered = filterTransaction(transaction);
      if (filtered === null) {
        return;
      }
      store.add(filtered); // continuous /v2 (+ OTLP tee) upload
      provider?.record(filtered); // incident-bundle performance.json
    },
    stop() {},
  };
}

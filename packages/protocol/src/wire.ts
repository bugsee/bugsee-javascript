// Canonical wire-shape types. Type-only; validated by tsc via wire.test-d.ts.
// The runtime structures that populate these live in @bugsee/core; this is the wire contract.

import type { AttributeValue, IssueType } from '@bugsee/types';
import type {
  FileType,
  NETWORK_MECHANISMS,
  NETWORK_STAGES,
  REPORT_MECHANISMS,
  REPORTING_TRIGGER_TYPES,
} from './constants';
import type { Severity } from './levels';

/**
 * How a captured issue originated — the capture "mechanism", analogous to
 * NetworkEvent.mechanism and Sentry's exception mechanism. Distinct from the issue `type`
 * (bug/crash/error) and from a report's trigger.
 */
export type Mechanism = (typeof REPORT_MECHANISMS)[number];

/**
 * JS runtime tag in `environment.runtime.type`.
 *
 * This is the RUNTIME, not the platform. `platform` is the OS the runtime is hosted on — that is what
 * every other Bugsee SDK puts there (iOS/Android send the OS name; the Rust SDK sends
 * macos/linux/windows) and what the backend indexes as `os_version`. The JS SDK used to put the
 * runtime's name and version in those two fields, which left `os_version` reading e.g. "24.15.0" —
 * the Node version — and scattered the real OS across `kernel_version` and `hardware.manufacturer`.
 */
export type RuntimeType =
  | 'web'
  | 'node'
  | 'bun'
  | 'deno'
  | 'workers'
  | 'edge-light'
  | 'service-worker'
  | 'web-worker'
  | 'electron-main'
  | 'electron-renderer';

/**
 * How a report was triggered, as every Bugsee SDK puts it on the wire in `source.type`
 * (appserver `code/constants/issue.js`). Distinct from the issue `type` (bug/crash/error), which is
 * DERIVED from this, and from the capture {@link Mechanism}.
 */
export type ReportingTriggerType = (typeof REPORTING_TRIGGER_TYPES)[number];

/** environment envelope. Metadata bags carry an index signature for optional fields. */
export interface EnvironmentEnvelope {
  /**
   * The OS the runtime is hosted on. `type` is the OS name and `version` its release — the pair the
   * backend reads as the platform key and `os_version`. Runtimes with real OS access (node/bun,
   * Electron main) fill these from `os`; the WEB tier derives them in-browser from
   * `navigator.userAgentData.platform` plus a user-agent parse (see @bugsee/browser's user-agent.ts).
   * Only the EDGE tiers have no OS to name at all and keep the isolate's own tag ('workers', …).
   */
  platform: {
    type: string;
    version: string;
    [key: string]: unknown;
  };
  /**
   * The browser identity, on the tiers that HAVE one (the web tier and an Electron renderer). `type` is
   * the display name — 'Chrome', 'Firefox', 'Safari', 'Edge' — which the viewer lowercases into a
   * Font Awesome brand class, so it is load-bearing rather than cosmetic. Omitted entirely off-browser;
   * the backend has declared this block for far longer than this SDK has filled it.
   */
  browser?: {
    type: string;
    version: string;
    [key: string]: unknown;
  };
  /**
   * The JS runtime itself — always present, on every tier. The sibling of `browser` (which the web SDK
   * fills with the browser identity) for runtimes that are not browsers.
   */
  runtime: {
    type: RuntimeType;
    /** The runtime's own version ('24.15.0'); '' where the runtime exposes none (edge isolates). */
    version: string;
    [key: string]: unknown;
  };
  hardware?: Record<string, unknown>;
  app?: Record<string, unknown>;
  sdk: {
    version: string;
    type: 'javascript';
    build?: string;
    options?: Record<string, unknown>;
  };
  wrapper?: null;
}

/** The /v2/issues body, also embedded verbatim in the bundle. */
export interface RequestJson {
  type: IssueType;
  summary: string;
  description?: string;
  labels?: string[];
  severity: Severity;
  email?: string;
  signatures?: string[];
  /**
   * How the report was triggered. `type` is what the collector reads to classify and to match
   * notification filters (`source_types`); omitting it left every JS issue with no trigger at all —
   * `Trigger: not reported` on the issue, and unmatchable by any filter. `mechanism` is the capture
   * mechanism, a finer-grained and INDEPENDENT axis (see {@link Mechanism}).
   */
  source: { type: ReportingTriggerType; mechanism: Mechanism; origin?: string };
  created_on: string; // ISO-8601 with Z
  environment: EnvironmentEnvelope;
  /**
   * The report's stable id, generated once when it is created, persisted with its durable record and sent UNCHANGED on every upload
   * attempt (the live one, a retry, a recovery by another page or process). The collector treats a repeat of the same key, within
   * its window, as the same report and answers the original issue instead of creating a second (bugsee-javascript#708; spec:
   * bugsee/specs `sdk/reporting/api/issues.md`, "idempotency_key"). 1-64 characters of `[A-Za-z0-9._:-]`. Omitted when there is none.
   */
  idempotency_key?: string;
  /**
   * The id of the request/execution context this report fired in (framework adapters). Matches the `context_id` stamped on the capture entries recorded within that
   * context, so a viewer can focus the recording on this one request. Omitted when no context was active.
   */
  context_id?: string;
  /**
   * The W3C trace this report fired in. `trace_id`
   * is the cross-project JOIN KEY — a frontend report and the backend report it triggered share it, so the
   * collector stitches them into one distributed transaction. Matches the `trace_id`/`span_id` stamped on the
   * capture entries recorded in the context. Omitted when no trace was active.
   */
  trace_id?: string;
  span_id?: string;
}

/** A file inventory entry in manifest.json. `attrs` lives here, not in request.json. */
export interface ManifestFileEntry {
  filename: string;
  type: FileType;
  name?: string;
  attrs?: Record<string, unknown>;
}

/** manifest.json. */
export interface ManifestJson {
  version: number;
  time: { start: number; end: number };
  files: ManifestFileEntry[];
  attrs: Record<string, AttributeValue>;
}

/** Network event stage values (corrected to Android-canonical). */
/**
 * Lifecycle stage of a network interaction. Request/response transports (fetch/xhr/
 * sendBeacon) use `before`→`complete` (+`redirect`/`error`/`abort`/`timing`). Connection/streaming
 * transports (ws/sse/webtransport) use `open`→`message`*→`close` (+`error`); each `message` carries a
 * `direction`. One transport instance emits multiple events sharing `id`/`sequence`.
 */
export type NetworkStage = (typeof NETWORK_STAGES)[number];
/**
 * The capture transport of a network entry. DERIVED from {@link NETWORK_MECHANISMS} — the list the upload
 * contract's `networkEntry.mechanism` enum is pinned to — so a producer cannot emit a value the contract
 * lacks (`'sendBeacon'` is a type error; a beacon is `'beacon'`).
 */
export type NetworkMechanism = (typeof NETWORK_MECHANISMS)[number];
/** Direction of a streamed frame / event / datagram (ws/sse/webtransport): client→server or back. */
export type NetworkDirection = 'in' | 'out';
/**
 * WebSocket event sub-type — Android's `WebSocketEventType`, serialized under the `event` key.
 *
 * The direction of a frame IS the event name in this vocabulary: `send` is outbound, `message` inbound.
 * The viewer reads this rather than {@link NetworkDirection}, so a JS entry without it rendered every
 * outbound frame as incoming. Android:
 *   `serializer.putKeyValue("event", webSocketEventType.getValue(), true)`
 *   `enum WebSocketEventType { Create("create"), Open("open"), Send("send"),
 *                              Message("message"), Close("close"), Error("error") }`
 */
export type WebSocketEventType = 'create' | 'open' | 'send' | 'message' | 'close' | 'error';
export type NoBodyReason =
  | 'size_too_large'
  | 'no_content_type'
  | 'unsupported_content_type'
  | 'cant_read_data';

/**
 * Canonical network event — a single shape spanning fetch, XHR, WebSocket, SSE and
 * WebTransport; the interceptor sets `mechanism` + the fields relevant to that transport. A request /
 * connection emits multiple entries sharing `id`/`sequence`.
 */
export interface NetworkEvent {
  timestamp: number;
  id: string;
  sequence: string;
  mechanism: NetworkMechanism;
  /** Request URL (fetch/xhr/beacon) or connection/session URL (ws/sse/webtransport). */
  url: string;
  /** HTTP method, or the handshake method for connection transports (GET for ws/sse, CONNECT for wt). */
  method: string;
  type: NetworkStage;
  size?: number;
  redirect?: boolean;
  status?: number;
  statusText?: string;
  customError?: string | null;
  /** Inbound vs outbound for a streamed frame / event / datagram (ws/sse/webtransport `message`). */
  direction?: NetworkDirection;
  /** WebSocket sub-type (Android parity, wire key `event`). `send` = outbound frame, `message` = inbound —
   *  this is what the viewer reads to tell the two apart. */
  event?: WebSocketEventType;
  /** Connection/session close code (ws/webtransport). */
  code?: number;
  /** Connection/session close or abort reason (ws/webtransport). */
  reason?: string;
  /** Sub-channel of a connection: the SSE event name, or a WebTransport stream/datagram identifier. */
  channel?: string;
  /** Resource Timing `initiatorType` of a sub-resource row: REQUIRED when `mechanism` is `resource`, absent on every other row. */
  initiator?: string;
  /** WebView BRIDGE only (bugsee/specs network.md, Timing model): the FINISH time (ms, the clock of `timestamp`, equal to the `complete`'s timestamp) on the `before` row of a `resource` pair. Never written to `network.json`. */
  finish?: number;
  custom?: {
    headers?: Record<string, string>;
    body?: string | null;
    error?: string | null;
    no_body_reason?: NoBodyReason | null;
    timings?: Record<string, number>;
    /** Resource rows only: the `nextHopProtocol` (optional). */
    protocol?: string;
    /** Resource rows only: `blocking`, when the engine reports it (optional). */
    renderBlocking?: string;
    /** Resource rows only: `cache`, when the engine reports it (optional). */
    delivery?: string;
    /** WebView BRIDGE rows only, never stored: the native de-duplication key (bugsee/specs network.md `urlKey`). */
    urlKey?: string;
  };
  override?: boolean;
}

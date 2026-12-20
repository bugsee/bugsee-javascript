// @bugsee/protocol — canonical wire shapes: types + sanitizer lists + shape redaction + option-key
// translator + enum maps. The single source of truth for the wire contract.
// Serializers + URL/stack scrubbing are core-coupled and live in @bugsee/core.

export {
  APP_TOKEN_FILENAME,
  BUNDLE_FILE_SUFFIX,
  DEFAULT_FILENAMES,
  type FileType,
  INPUT_STREAM_VERSION,
  MANIFEST_JSON_FILENAME,
  MANIFEST_VERSION,
  NAME_SOURCE_ATTRIBUTE,
  NETWORK_MECHANISMS,
  NETWORK_STAGES,
  REPORT_MECHANISMS,
  REPORTING_TRIGGER_TYPES,
  REQUEST_JSON_FILENAME,
  VIDEO_AUX_VERSION,
} from './constants';
export { EMAIL_ADDRESS, redactEmails } from './email';
export {
  LogLevel,
  logLevelFromWire,
  logLevelToWire,
  Severity,
  severityFromWire,
  severityToWire,
} from './levels';
export { sanitizeLocationName, sanitizeLocationUrl, TRUNCATED_URL_MARKER } from './location-url';
export {
  BugseeOption,
  type BugseeOptionKey,
  type BugseeOptionTypes,
  optionKeyFromWire,
  optionKeyToWire,
  optionsToWire,
} from './options';
export {
  contentTypeOf,
  gateNetworkBody,
  type NetworkBodyGateOptions,
  sanitizeBody,
  sanitizeHeaders,
  sanitizeJson,
  sanitizeParams,
} from './sanitize';
export {
  MAX_ROUTE_CHARS,
  MAX_VIEW_FIELD_CHARS,
  normalizeView,
  queryStart as routeQueryStart,
  sanitizeRoutePattern,
  VIEW_NONE,
  type ViewValue,
} from './screen-names';
export {
  isSensitiveHeader,
  isSensitiveKey,
  isSensitiveUrlKey,
  REDACTED,
  REDACTED_URL_ENCODED,
  SENSITIVE_HEADERS,
  SENSITIVE_KEY_SUBSTRINGS,
  SENSITIVE_URL_KEYS,
} from './sensitive';
export { redactShapes, type ShapeRedactionOptions, unfinishedSecretStart } from './shapes';
export {
  EVENT_PARAMS,
  EventName,
  eventParamProblems,
  TRACE_SPEC,
  TraceName,
  type TraceSpec,
  type TraceUnit,
  type TraceValueType,
} from './system-names';
export { THERMAL_STATE_WIRE, thermalStateWire } from './thermal-state';
export { bytesToMegabytes } from './units';
export { sanitizeErrorMessage, sanitizeOriginFormPath, sanitizeUrl, sanitizeUrlPath } from './url';
export type {
  EnvironmentEnvelope,
  ManifestFileEntry,
  ManifestJson,
  Mechanism,
  NetworkDirection,
  NetworkEvent,
  NetworkMechanism,
  NetworkStage,
  NoBodyReason,
  ReportingTriggerType,
  RequestJson,
  RuntimeType,
} from './wire';

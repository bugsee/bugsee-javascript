// Guards `packages/protocol/upload-contract.schema.json` against drifting from the TypeScript wire
// contract it mirrors.
//
// The schema is a hand-written JSON Schema (the same approach @bugsee/webview takes with
// bridge-protocol.schema.json). Hand-written means it CAN drift from wire.ts/constants.ts — and a schema
// that has silently drifted is worse than none, because it validates the wrong contract while looking
// authoritative. These tests pin every enum in the schema to its TS union, so adding a FileType or a
// RuntimeType without updating the schema fails here rather than in production.
//
// Introduced with the e2e harness rework: the adversarial review found the e2e mock
// collector "validates nothing — it is a byte sink, not a contract", which is how wire defects such as the never-called logLevelToWire survived e2e.
import { describe, expect, it } from 'vitest';
import schema from '../upload-contract.schema.json' with { type: 'json' };
import {
  DEFAULT_FILENAMES,
  NETWORK_MECHANISMS,
  NETWORK_STAGES,
  REPORT_MECHANISMS,
  REPORTING_TRIGGER_TYPES,
} from './constants';
import { Severity } from './levels';

/** Enum values declared at a JSON-pointer-ish path in the schema. */
const enumAt = (path: string[]): string[] => {
  let node: unknown = schema;
  for (const key of path) node = (node as Record<string, unknown>)[key];
  return (node as { enum: string[] }).enum;
};

describe('upload-contract.schema.json ↔ TypeScript wire contract', () => {
  it('declares every FileType the SDK can emit', () => {
    // DEFAULT_FILENAMES is keyed by every FileType except 'attachment' (which has no default name),
    // so it is the runtime-visible source of truth for the union.
    const fromCode = [...Object.keys(DEFAULT_FILENAMES), 'attachment'].sort();
    const fromSchema = [
      ...enumAt([
        'definitions',
        'manifestJson',
        'properties',
        'files',
        'items',
        'properties',
        'type',
      ]),
    ].sort();
    expect(fromSchema).toEqual(fromCode);
  });

  it('covers the full numeric Severity range', () => {
    const numeric = Object.values(Severity).filter((v): v is number => typeof v === 'number');
    const sev = (
      schema.definitions.requestJson.properties as {
        severity: { minimum: number; maximum: number };
      }
    ).severity;
    expect(sev.minimum).toBe(Math.min(...numeric));
    expect(sev.maximum).toBe(Math.max(...numeric));
  });

  it('requires sdk.type to be exactly "javascript" — the backend JS discriminator', () => {
    // worker/jobs/bundle.py routes JS crashes on this value; a loosened schema would stop protecting it.
    expect(schema.definitions.environmentEnvelope.properties.sdk.properties.type.const).toBe(
      'javascript',
    );
  });

  it('requires the runtime block — every tier fills it, so a missing one is a defect', () => {
    expect(schema.definitions.environmentEnvelope.required).toContain('runtime');
    expect(schema.definitions.environmentEnvelope.properties.runtime.required).toEqual([
      'type',
      'version',
    ]);
  });

  it('declares the browser block, and does NOT require it — only browser tiers have one', () => {
    // The backend has had `environment.browser` declared for far longer than this SDK filled it
    // (appserver _environment.js). The web tier fills it now; node/bun/edge must keep omitting
    // it, so it is a declared-but-optional property rather than a required one.
    const env = schema.definitions.environmentEnvelope as {
      required: string[];
      properties: { browser: { required: string[]; properties: Record<string, unknown> } };
    };
    expect(env.required).not.toContain('browser');
    expect(env.properties.browser.required).toEqual(['type', 'version']);
  });

  it('leaves platform.type OPEN, because it is an OS name and not an SDK-side enum', () => {
    // The host tiers report the OS ('macos'/'linux'/'windows' — the set bugsee-rust reports), and node
    // can name OSes beyond those three. Enumerating them here would reject a legitimate host rather
    // than catch a defect; the enum that must stay closed is the runtime one below.
    const platformType = schema.definitions.environmentEnvelope.properties.platform.properties
      .type as { type: string; minLength: number; enum?: unknown };
    expect(platformType.type).toBe('string');
    expect(platformType.enum).toBeUndefined();
    expect(platformType.minLength).toBe(1); // but never blank — the backend rejects a session without it
  });

  it('lists the RUNTIME types the SDK actually reports', () => {
    // Pinned explicitly: these are the values the wire contract defines, and a new runtime
    // must be added here deliberately.
    expect([...enumAt(['definitions', 'runtimeType'])].sort()).toEqual(
      [
        'web',
        'node',
        'bun',
        'deno',
        'workers',
        'edge-light',
        'service-worker',
        'web-worker',
        'electron-main',
        'electron-renderer',
      ].sort(),
    );
  });

  it('declares exactly the report triggers the SDK can emit (REPORTING_TRIGGER_TYPES)', () => {
    // `ReportingTriggerType` is DERIVED from REPORTING_TRIGGER_TYPES; assembly sends any other `source.type` as one of these.
    expect([...enumAt(['definitions', 'reportingTriggerType'])].sort()).toEqual(
      [...REPORTING_TRIGGER_TYPES].sort(),
    );
    expect(REPORTING_TRIGGER_TYPES).toContain('unknown');
  });

  it('declares exactly the report mechanisms the SDK can emit (REPORT_MECHANISMS)', () => {
    // `Mechanism` is DERIVED from REPORT_MECHANISMS, so this pins every producer the type system checks to
    // the schema: a value the schema lacks cannot be added to the type without failing here.
    expect([...enumAt(['definitions', 'mechanism'])].sort()).toEqual([...REPORT_MECHANISMS].sort());
    expect([...REPORT_MECHANISMS].sort()).toEqual(
      [
        'programmatic',
        'uncaught',
        'unhandledrejection',
        'console-error',
        'http-error',
        'hang',
        'snapshot',
        'manual-dialog',
        'angular.error_handler',
        'react.error_boundary',
        'react.root_error',
        'react.route_error',
        'vue.error_handler',
        'svelte.handle_error',
        'solid.error_boundary',
        'astro.hydration',
      ].sort(),
    );
  });

  it('declares exactly the NETWORK mechanisms the SDK can emit (NETWORK_MECHANISMS)', () => {
    // `NetworkMechanism` is DERIVED from NETWORK_MECHANISMS. The sendBeacon interceptor once emitted
    // `sendBeacon` while this schema said `beacon` — the type union and the schema were two hand-kept
    // lists, so tsc accepted the producer and only the e2e collector saw the violation.
    expect([...enumAt(['definitions', 'networkEntry', 'properties', 'mechanism'])].sort()).toEqual(
      [...NETWORK_MECHANISMS].sort(),
    );
  });

  it('declares exactly the network STAGES the SDK can emit (NETWORK_STAGES), `abort` included', () => {
    // `NetworkStage` is DERIVED from NETWORK_STAGES. The fetch / xhr / node:http interceptors emit `abort` for a
    // caller-cancelled request (Android's RequestAborted), which the schema's `type` enum once lacked
    // (with `redirect` and `timing`, Android's other stages) while listing `after` / `create` / `cancel`, which no
    // producer emits. Android's NetworkEventStage values: before, complete, redirect, error, abort, timing.
    expect([...enumAt(['definitions', 'networkEntry', 'properties', 'type'])].sort()).toEqual(
      [...NETWORK_STAGES].sort(),
    );
    for (const stage of ['abort', 'redirect', 'timing']) expect(NETWORK_STAGES).toContain(stage);
    for (const stale of ['after', 'create', 'cancel']) expect(NETWORK_STAGES).not.toContain(stale);
  });

  it('declares the resource mechanism and its REQUIRED-for-resource top-level initiator field (#831, bugsee/specs#122)', () => {
    expect(NETWORK_MECHANISMS).toContain('resource');
    const props = schema.definitions.networkEntry.properties as unknown as Record<
      string,
      { type?: string }
    >;
    expect(props.initiator?.type).toBe('string');
    // required only for the resource mechanism: a conditional, so every other mechanism stays valid without it
    const entry = schema.definitions.networkEntry as {
      if?: unknown;
      then?: { required?: string[]; if?: unknown; then?: { required?: string[] } };
    };
    expect(entry.then?.required).toEqual(['initiator']);
    expect(JSON.stringify(entry.if)).toContain('"resource"');
    // the `before` row of a resource also REQUIRES `finish` (the pair timing model, bugsee/specs network.md)
    expect(props.finish?.type).toBe('number');
    expect(JSON.stringify(entry.then?.if)).toContain('"before"');
    expect(entry.then?.then?.required).toEqual(['finish']);
  });

  it('names a navigator.sendBeacon entry `beacon`, never `sendBeacon`', () => {
    expect(NETWORK_MECHANISMS).toContain('beacon');
    expect(NETWORK_MECHANISMS).not.toContain('sendBeacon');
  });

  it('declares the optional idempotency_key exactly as the collector spec words it (bugsee/specs#117)', () => {
    const props = schema.definitions.requestJson.properties as {
      idempotency_key: { type: string; pattern: string };
    };
    const required = (schema.definitions.requestJson as { required: string[] }).required;
    expect(required).not.toContain('idempotency_key');
    const pattern = new RegExp(props.idempotency_key.pattern);
    expect(props.idempotency_key.type).toBe('string');
    for (const ok of ['a', 'lq3k9x-ab12cd34', 'legacy.a.b.c:1_Z', 'a'.repeat(64)]) {
      expect(pattern.test(ok), ok).toBe(true);
    }
    for (const bad of ['', 'a'.repeat(65), 'has space', 'a/b']) {
      expect(pattern.test(bad), bad).toBe(false);
    }
  });

  it('rejects all-zero W3C ids, which are invalid per the spec', () => {
    const props = schema.definitions.requestJson.properties as {
      trace_id: { not: { const: string } };
      span_id: { not: { const: string } };
    };
    expect(props.trace_id.not.const).toBe('0'.repeat(32));
    expect(props.span_id.not.const).toBe('0'.repeat(16));
  });
});

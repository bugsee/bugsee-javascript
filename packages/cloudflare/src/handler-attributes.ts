import { ArrayIsArray, NumberIsNaN } from '@bugsee/util';
import type { AttributeValue } from '@bugsee/vercel-edge';
import type { MessageBatch, ScheduledController, TraceItem } from './cloudflare-types';

// Per-handler-type context attributes for the non-fetch Cloudflare triggers.
// Keys follow OTel FaaS conventions (`faas.trigger`, `faas.cron`, `messaging.*`) plus a `cloudflare.handler`
// marker so an incident report names WHICH trigger fired (`faas.trigger` alone can't tell email from tail).
// PII-safe: no email addresses, no message bodies/payloads. Defensive — a malformed trigger arg degrades to the
// marker rather than throwing (these run on real Cloudflare objects, but never trust the shape blindly).

/** Cron (`scheduled`) → `faas.trigger: timer` + the cron expression + the canonical `faas.time` (the scheduled
 *  invocation time, ISO-8601 — OTel FaaS). A non-representable scheduledTime is dropped, never thrown. */
export function scheduledAttributes(
  controller: ScheduledController,
): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {
    'faas.trigger': 'timer',
    'cloudflare.handler': 'scheduled',
  };
  // Guarded (round 22): `?.` covers only null / undefined; a controller that cannot be read degrades to the markers.
  try {
    const cron = controller?.cron;
    if (typeof cron === 'string') {
      attributes['faas.cron'] = cron;
    }
    const scheduledTime = controller?.scheduledTime;
    if (typeof scheduledTime === 'number') {
      const time = new Date(scheduledTime);
      if (!NumberIsNaN(time.getTime())) {
        attributes['faas.time'] = time.toISOString(); // guard: an out-of-range epoch-ms → Invalid Date, omit
      }
    }
  } catch {
    // unreadable: the markers
  }
  return attributes;
}

/** Queue (`queue`) → `faas.trigger: pubsub` + the queue name + the batch size. */
export function queueAttributes(batch: MessageBatch): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {
    'faas.trigger': 'pubsub',
    'cloudflare.handler': 'queue',
  };
  // Guarded (round 22), as scheduledAttributes.
  try {
    const queue = batch?.queue;
    if (typeof queue === 'string') {
      attributes['messaging.destination.name'] = queue;
    }
    const messages = batch?.messages;
    if (ArrayIsArray(messages)) {
      attributes['messaging.batch.message_count'] = messages.length;
    }
  } catch {
    // unreadable: the markers
  }
  return attributes;
}

/** Email (`email`) → `faas.trigger: other`. The from/to addresses are deliberately NOT stamped (PII). */
export function emailAttributes(): Record<string, AttributeValue> {
  return { 'faas.trigger': 'other', 'cloudflare.handler': 'email' };
}

/** Tail (`tail`) → `faas.trigger: other` + the forwarded-event count. */
export function tailAttributes(events: ReadonlyArray<TraceItem>): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {
    'faas.trigger': 'other',
    'cloudflare.handler': 'tail',
  };
  if (ArrayIsArray(events)) {
    attributes['cloudflare.tail.event_count'] = events.length;
  }
  return attributes;
}

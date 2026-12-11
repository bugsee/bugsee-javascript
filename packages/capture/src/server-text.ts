import { redactEmails, sanitizeErrorMessage } from '@bugsee/protocol';

/**
 * Free text the SERVER (or the failure) chooses, as a captured field: an HTTP reason phrase, a WebSocket / WebTransport close reason,
 * an SSE event name, a failure message. A server can put the user in it (`Unknown user alice@example.com`). `sanitizeErrorMessage`
 * redacts URLs, credentials and secret shapes but not an e-mail address, so the SDK's one e-mail rule runs after it.
 */
export function sanitizeServerText(value: string): string {
  return redactEmails(sanitizeErrorMessage(value));
}

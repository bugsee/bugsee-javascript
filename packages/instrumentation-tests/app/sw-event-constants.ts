/** The message the Service Worker's wrapped `fetch` handler throws for `/boom` (`sw-event-worker.ts`). */
export const SW_BOOM_MESSAGE = 'sw fetch handler boom';

/** The message of an error the worker throws from an UNWRAPPED `message` handler (the detector's control case). */
export const SW_UNWRAPPED_MESSAGE = 'sw unwrapped message handler crash';

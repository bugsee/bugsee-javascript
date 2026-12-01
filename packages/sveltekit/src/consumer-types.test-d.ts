// Compile-time consumer check (issue #261): both Bugsee hooks must be accepted by SvelteKit's own `Handle`
// and by `sequence()` under strict TypeScript, with no cast. Never executed.
import type { Handle } from '@sveltejs/kit/hooks';
import { sequence } from '@sveltejs/kit/hooks';
import { createEdgeHandle } from './edge';
import { createHandle, handle } from './handle';

export const direct: Handle = createHandle();
export const bare: Handle = handle;
export const composed: Handle = sequence(createHandle(), createEdgeHandle(), handle);

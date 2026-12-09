import { describe, expect, it, vi } from 'vitest';
// The package entry, not the module: a consumer names these through `@bugsee/browser-utils` (round 21, item 9).
import { createFetchTransport, type FetchTransportOptions } from './index';

describe('@bugsee/browser-utils public surface', () => {
  it('exports FetchTransportOptions, the second parameter of createFetchTransport', async () => {
    const fetchImpl = vi.fn();
    const options: FetchTransportOptions = { departed: () => true };
    const transport = createFetchTransport(fetchImpl, options);
    await expect(transport('https://example.test/')).rejects.toThrow(
      'the page that made this request has left',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

// The user's network filter (`client.setNetworkEventFilter`) is the application's veto over what leaves the device about a request. The
// capture pipeline applies it before an event is stored; a subscriber of the RAW interceptor (the rejection context: "which host failed just
// before this rejection") would bypass it, and put a host the app vetoed into a report description. This wraps a network source so a
// subscriber sees only what the filter lets through (and as the filter rewrote it), exactly as the capture provider does.

import type { NetworkSource } from '@bugsee/capture';
import { type FilterStore, getFilters, runFilter } from '@bugsee/core';
import { ObjectCreate } from '@bugsee/util';

export function respectingNetworkFilter(
  source: NetworkSource,
  filters: () => FilterStore | undefined = getFilters,
): NetworkSource {
  const wrapped = ObjectCreate(source) as NetworkSource;
  wrapped.onAny = (listener) =>
    source.onAny((stage, event) => {
      const store = filters();
      if (store?.network == null) {
        listener(stage, event);
        return;
      }
      // A COPY: the filter contract allows mutating the event in place, and the capture provider runs the same filter on the same object.
      const out = runFilter(store.network, { ...event }, store.onError);
      if (out !== null) listener(stage, out);
    });
  return wrapped;
}

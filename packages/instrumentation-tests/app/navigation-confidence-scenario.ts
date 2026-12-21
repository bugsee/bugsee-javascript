// Real-browser scenario for navigation timing confidence (#511): feeds the real `collectNavigationTiming` a
// fake transaction against the real window and exposes the attributes it set.
import { collectNavigationTiming } from '../../performance/src/page-load';

const w = globalThis as unknown as Record<string, unknown>;
w.__collect = () => {
  const attrs: Record<string, unknown> = {};
  const span = {
    setAttribute: (k: string, v: unknown) => {
      attrs[k] = v;
      return span;
    },
  };
  collectNavigationTiming({ performance: performance as never }, span as never);
  return attrs;
};
w.__ready = true;

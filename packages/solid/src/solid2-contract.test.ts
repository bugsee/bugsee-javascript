import * as solid2 from 'solid-js-v2';
import { createEffect, type Errored } from 'solid-js-v2';
import { describe, expect, expectTypeOf, it } from 'vitest';

// Contract pins against the REAL solid-js@2 package (installed under an alias next to the solid-js@1 dev
// dependency). The adapter is a structural peer, so it keeps working on Solid 2; what changed is the NAMES
// and SHAPES the README recipes wire it into. These tests fail if those README claims go stale.
// (@solidjs/router@2 cannot be pinned the same way: it requires a `solid-js@^2` peer that pnpm cannot bind to
// an aliased package. Its `useRouteMatches()` -> `RouteMatch[]` with `route.pattern: string` was checked by hand.)

describe('Solid 2 compatibility (real solid-js@2)', () => {
  it('has no ErrorBoundary/catchError/onError; Errored + createErrorBoundary replace them', () => {
    const names = Object.keys(solid2);
    expect(names).not.toContain('ErrorBoundary');
    expect(names).not.toContain('catchError');
    expect(names).not.toContain('onError');
    expect(names).toContain('Errored');
    expect(names).toContain('createErrorBoundary');
  });

  it('Errored hands its fallback an error ACCESSOR (the README calls err(), not err)', () => {
    type Fallback = Extract<Parameters<typeof Errored>[0]['fallback'], (...a: never[]) => unknown>;
    expectTypeOf<Parameters<Fallback>[0]>().toBeFunction();
    expectTypeOf<ReturnType<Parameters<Fallback>[0]>>().toBeUnknown();
  });

  it('createEffect takes a compute function AND an effect function (README: createEffect(matches, fn))', () => {
    const compute = (): string[] => [];
    createEffect(compute, (m) => {
      expectTypeOf(m).toEqualTypeOf<string[]>();
    });
    // The Solid 1 single-function form no longer type-checks.
    // @ts-expect-error Solid 2 requires the effect function
    createEffect(compute);
  });
});

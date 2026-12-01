/// <reference types="node" />
import * as solid2 from 'solid-js-v2';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { RouteMatch } from 'solid-router-v2';
import { describe, expect, it } from 'vitest';
import { routePatternFromSolidMatches, type SolidRouteMatchLike } from './router';

// Contract pins against the REAL solid-js@2 / @solidjs/router@2 packages (installed under aliases next to
// the solid-js@1 dev dependency). The adapter is a structural peer, so it keeps working on Solid 2; what
// changed is the NAMES the README recipes wire it into. These tests fail if the README's claims go stale.

// Compile-time: a real router-2 match is assignable to the structural shape the adapter reads.
const assignable = (m: RouteMatch[]): readonly SolidRouteMatchLike[] => m;

describe('Solid 2 compatibility (real packages)', () => {
  it('solid-js@2 has no ErrorBoundary/catchError/onError; Errored + createErrorBoundary replace them', () => {
    const names = Object.keys(solid2);
    expect(names).not.toContain('ErrorBoundary');
    expect(names).not.toContain('catchError');
    expect(names).not.toContain('onError');
    expect(names).toContain('Errored');
    expect(names).toContain('createErrorBoundary');
  });

  it('@solidjs/router@2 has useRouteMatches, not useCurrentMatches', () => {
    // Read the published typings: importing the router would load its solid-js peer (resolved to 1.x here).
    const dts = readFileSync(
      fileURLToPath(new URL('../node_modules/solid-router-v2/dist/index.d.ts', import.meta.url)),
      'utf8',
    );
    expect(dts).toMatch(/\buseRouteMatches\b/);
    expect(dts).not.toMatch(/\buseCurrentMatches\b/);
  });

  it('names the route from a router-2 match shape', () => {
    const matches = [{ route: { pattern: '/users/:id' } }] as unknown as RouteMatch[];
    expect(routePatternFromSolidMatches(assignable(matches))).toBe('/users/:id');
  });
});

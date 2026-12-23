import type { Bugsee } from '@bugsee/browser';
import {
  Component,
  type ComponentType,
  createElement,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { claimCatch } from './caught-pairing';
import { type ReactErrorMechanism, reportReactErrorThen } from './report';

// The @bugsee/react ERROR SEAM. `BugseeErrorBoundary` is a class component (only
// class components can be React error boundaries): it catches a render error in its subtree, reports it
// via `reportReactError` (the component stack shown as the last, display-only link of the error's `cause` chain, kept beside
// the error and never written into it or its causes), and renders a fallback. The
// `withBugseeErrorBoundary` HOC wraps any component. React itself is only imported HERE (the structural-peer
// boundary); the reporting core (`./report`) stays React-free + injection-tested.

export interface BugseeErrorBoundaryProps {
  children?: ReactNode;
  /** Rendered when a descendant throws: a node, or `(error) => node`. Default: render nothing (`null`). */
  fallback?: ReactNode | ((error: unknown) => ReactNode);
  /** Resolve the client (default: the process-singleton carrier client). Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Called AFTER the error is reported (e.g. app-level logging / a toast). */
  onError?: (error: unknown, componentStack: string | undefined) => void;
  /** Capture mechanism (default `react.error_boundary`). */
  mechanism?: ReactErrorMechanism;
  /**
   * Whether the application recovered from the error. Default: `true` when a `fallback` is given (the boundary renders a recovery UI; `null`, `false` and `''` render nothing, so they are not one),
   * `false` without one (nothing was supplied: an `error` report with `handled: false`).
   */
  handled?: boolean;
}

/** A fallback that renders something: `undefined`, `null`, `false`, `true` and `''` render nothing, so they are no recovery UI. A function fallback counts as one (whatever it returns is not known until React calls it). */
const isRenderedFallback = (fallback: BugseeErrorBoundaryProps['fallback']): boolean =>
  fallback !== undefined && fallback !== null && typeof fallback !== 'boolean' && fallback !== '';

interface BugseeErrorBoundaryState {
  hasError: boolean;
  error: unknown;
}

export class BugseeErrorBoundary extends Component<
  BugseeErrorBoundaryProps,
  BugseeErrorBoundaryState
> {
  override state: BugseeErrorBoundaryState = { hasError: false, error: undefined };

  /** React applies the returned object as the next state — flip to the error view. */
  static getDerivedStateFromError(error: unknown): BugseeErrorBoundaryState {
    return { hasError: true, error };
  }

  /** React's error side-channel: report it (with the component stack), then run the app's `onError`. */
  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const componentStack = errorInfo.componentStack ?? undefined;
    reportReactErrorThen(
      error,
      {
        callSiteBoundary: this.componentDidCatch,
        ...(componentStack !== undefined ? { componentStack } : {}),
        ...(this.props.getClient !== undefined ? { getClient: this.props.getClient } : {}),
        mechanism: this.props.mechanism ?? 'react.error_boundary',
        handled: this.props.handled ?? isRenderedFallback(this.props.fallback),
      },
      // A primitive has no instance for the core to dedup on: once THIS report is dispatched, tell the root hook the catch is filed here.
      () => claimCatch(error, this, this.props.getClient),
    );
    this.props.onError?.(error, componentStack);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      const { fallback } = this.props;
      return typeof fallback === 'function' ? fallback(this.state.error) : (fallback ?? null);
    }
    return this.props.children ?? null;
  }
}

/** Wrap a component so a render error in its subtree is caught + reported (the HOC form of the boundary). */
export function withBugseeErrorBoundary<P extends object>(
  Wrapped: ComponentType<P>,
  boundaryProps?: Omit<BugseeErrorBoundaryProps, 'children'>,
): ComponentType<P> {
  const Boundary = (props: P): ReactNode =>
    createElement(BugseeErrorBoundary, boundaryProps, createElement(Wrapped, props));
  // `||` not `??`: an anonymous component has an empty-string `name`, which is not nullish.
  Boundary.displayName = `withBugseeErrorBoundary(${Wrapped.displayName || Wrapped.name || 'Component'})`;
  return Boundary;
}

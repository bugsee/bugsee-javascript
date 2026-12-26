import { type CaptureProvider, getOrCreateInterceptor, type Interceptor } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { createFetchInterceptor, type FetchTarget } from './fetch-interceptor';
import { createNetworkInterceptor } from './network-interceptor';
import {
  createNetworkCaptureProvider,
  createNetworkSourceProvider,
  type NetworkSource,
} from './network-provider';
import type { RequestDecoratable } from './request-decorator';
import {
  createResourceTimingSource,
  defaultResourceTimingEnv,
  isResourceTimingSupported,
  type ResourceTimingEnv,
  type ResourceTimingSource,
  type ResourceTimingSourceOptions,
} from './resource-timing-source';
import { createSendBeaconInterceptor, type SendBeaconTarget } from './send-beacon-interceptor';
import { createSseInterceptor } from './sse-interceptor';
import { createWebSocketInterceptor } from './web-socket-interceptor';
import { createWebTransportInterceptor } from './web-transport-interceptor';
import { createXhrInterceptor, type XhrTarget } from './xhr-interceptor';

// One-call network capture wiring: build every cross-runtime network sub-interceptor (fetch / xhr /
// sendBeacon / websocket / sse / webtransport), aggregate them under the NetworkInterceptor umbrella,
// and create the networkProvider subscribed to it. Each sub self-skips when its global is absent, so this is safe on
// any runtime — no detection needed here. Platform-specific sources (e.g. Node's node:http) are folded
// in via `additionalSources`. The provider is registered with the client (captureNetwork-gated; its
// subscription activates the umbrella → the available subs); the returned umbrella is the single source
// other consumers (APM, user code) subscribe to for ALL network events.
//
// Each leaf is obtained through the process Carrier (getOrCreateInterceptor, keyed by interceptor
// name), so duplicated module copies converge on ONE instance per leaf and a runtime global is patched
// exactly once (#47). Consequently the FIRST installer's leaf options (now/isInternal/fetchTarget)
// win — a later call reuses the existing singletons and its options for an already-built leaf are
// ignored. The umbrella + provider stay per-install (they consume the shared leaves).

type NetworkUmbrella = Interceptor<Record<NetworkStage, NetworkEvent>>;

export interface InstallNetworkCaptureOptions {
  /** Wall-clock source shared by the sub-interceptors; injectable. Default each uses Date.now. */
  now?: () => number;
  /** SDK self-isolation predicate for the request/response transports (fetch/xhr/sendBeacon).
   *  Default X-Bugsee-Internal. */
  isInternal?: (url: string, requestHeaders: Record<string, string>) => boolean;
  /** Override the fetch target (a custom/library fetch, or for tests). Default globalThis.fetch. */
  fetchTarget?: FetchTarget;
  /** Override the XMLHttpRequest target (a custom impl, or for tests). Default globalThis.XMLHttpRequest. */
  xhrTarget?: XhrTarget;
  /** Override the sendBeacon target (a custom impl, or for tests). Default navigator.sendBeacon. */
  sendBeaconTarget?: SendBeaconTarget;
  /** Extra platform-specific network sources to aggregate (e.g. Node's node:http interceptor). */
  additionalSources?: readonly NetworkSource[];
  /** Carrier host for the leaf singletons; injectable for tests. Default the real `globalThis`. */
  carrier?: object;
  /** Capture response bodies (bounded read) in the request interceptors. Default true (interceptor default). */
  captureBodies?: boolean;
  /** Max response-body bytes read before stopping (bounded). Default 20480 (interceptor default). */
  maxBodyBytes?: number;
  /**
   * Include the WebSocket leaf. Default true; ONLY an explicit `false` leaves it out, so the WebSocket constructor is never patched
   * and no websocket entry is recorded. A leaf toggle UNDER the network umbrella: the provider (and so every leaf) is still gated by
   * the network switch.
   */
  captureWebSocket?: boolean;
  /**
   * Build the Resource Timing source (#831): sub-resource rows (scripts, styles, images, ...) the browser loads by itself. OFF
   * unless a launcher turns it on, because the default is a per-launcher decision (WebView on, others pending) and Node/Bun/edge
   * must never install it. Also absent when the engine has no resource observer.
   */
  captureResourceTiming?: boolean;
  /** Resource Timing source options and injectable environment (tests). Only read with `captureResourceTiming: true`. */
  resourceTiming?: ResourceTimingSourceOptions & { env?: ResourceTimingEnv };
}

/** The Resource Timing source and the provider that writes its rows (register it beside `NetworkCapture.provider`, with the same gate). */
export interface ResourceTimingCapture {
  source: ResourceTimingSource;
  provider: CaptureProvider;
}

export interface NetworkCapture {
  /** The umbrella network source — subscribe once for ALL network events; also accepts request
   *  decorators (fanned out to the fetch/xhr leaves) for trace-context propagation. */
  interceptor: NetworkUmbrella & RequestDecoratable;
  /** The network capture provider — register with the client to record `network` entries. */
  provider: CaptureProvider;
  /**
   * Turn the WebSocket leaf off (the page's `WebSocket` constructor is restored at once, unless a page library has since subclassed it: then ours stays underneath, inert) or back on, while the provider runs.
   * Only a leaf that was built can be turned on: with `captureWebSocket: false` at install this does nothing, so the launch
   * value and the runtime value are ANDed. Safe to call before the provider starts.
   */
  setWebSocketEnabled(enabled: boolean): void;
  /** Sub-resource rows from Resource Timing; undefined when not asked for or unsupported. Its OWN provider, never the umbrella. */
  resourceTiming?: ResourceTimingCapture;
}

interface BodyPolicyTarget {
  setBodyPolicy?: (policy: { captureBodies?: boolean; maxBodyBytes?: number }) => void;
}

export function installNetworkCapture(options: InstallNetworkCaptureOptions = {}): NetworkCapture {
  const nowOpt = options.now !== undefined ? { now: options.now } : {};
  const httpOpts = {
    ...nowOpt,
    ...(options.isInternal !== undefined ? { isInternal: options.isInternal } : {}),
  };
  // Body-capture policy shared by the request/response interceptors (fetch + xhr).
  const bodyOpts = {
    ...(options.captureBodies !== undefined ? { captureBodies: options.captureBodies } : {}),
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
  };
  // Each leaf is a process-global singleton on the carrier (one patch per global, module-dup safe).
  // Passing options.carrier === undefined falls back to getOrCreateInterceptor's globalThis default.
  const carrier = options.carrier;
  const leaf = (name: string, make: () => NetworkUmbrella): NetworkUmbrella =>
    getOrCreateInterceptor<Record<NetworkStage, NetworkEvent>>(name, make, carrier);
  const webSocketLeaf =
    options.captureWebSocket === false
      ? undefined
      : leaf('websocket', () => createWebSocketInterceptor(nowOpt));
  // The leaves are process singletons (the first caller's constructor options win), so the body policy of THIS launch is applied to
  // an existing leaf explicitly: a relaunch with other options must not keep reading with the first launch's.
  const withBodyPolicy = (source: NetworkUmbrella): NetworkUmbrella => {
    (source as unknown as BodyPolicyTarget).setBodyPolicy?.(bodyOpts);
    return source;
  };
  const sources: NetworkUmbrella[] = [
    withBodyPolicy(
      leaf('fetch', () =>
        createFetchInterceptor({
          ...httpOpts,
          ...(options.fetchTarget !== undefined ? { target: options.fetchTarget } : {}),
          ...bodyOpts,
        }),
      ),
    ),
    withBodyPolicy(
      leaf('xhr', () =>
        createXhrInterceptor({
          ...httpOpts,
          ...bodyOpts,
          ...(options.xhrTarget !== undefined ? { target: options.xhrTarget } : {}),
        }),
      ),
    ),
    // A request/response transport like fetch/xhr (so it takes httpOpts), but with no response to read:
    // its body policy is the provider's shared gate, so it takes no bodyOpts.
    leaf('sendbeacon', () =>
      createSendBeaconInterceptor({
        ...httpOpts,
        ...(options.sendBeaconTarget !== undefined ? { target: options.sendBeaconTarget } : {}),
      }),
    ),
    ...(webSocketLeaf === undefined ? [] : [webSocketLeaf]),
    leaf('sse', () => createSseInterceptor(nowOpt)),
    leaf('webtransport', () => createWebTransportInterceptor(nowOpt)),
  ];
  const interceptor = createNetworkInterceptor(...sources, ...(options.additionalSources ?? []));
  let resourceTiming: ResourceTimingCapture | undefined;
  if (options.captureResourceTiming === true) {
    const { env: givenEnv, ...rest } = options.resourceTiming ?? {};
    const env = givenEnv ?? defaultResourceTimingEnv(options.now);
    if (isResourceTimingSupported(env)) {
      const source = createResourceTimingSource(env, {
        ...(carrier !== undefined ? { carrier } : {}),
        ...rest,
        // The umbrella's sse / sendBeacon rows mark their URLs as already reported (it filters by mechanism).
        claims: [interceptor, ...(rest.claims ?? [])],
      });
      resourceTiming = {
        source,
        provider: createNetworkSourceProvider('network-resource-timing', source),
      };
    }
  }
  return {
    interceptor,
    provider: createNetworkCaptureProvider(interceptor),
    ...(resourceTiming !== undefined ? { resourceTiming } : {}),
    setWebSocketEnabled(enabled: boolean): void {
      if (webSocketLeaf !== undefined) {
        interceptor.setSourceEnabled(webSocketLeaf, enabled);
      }
    },
  };
}

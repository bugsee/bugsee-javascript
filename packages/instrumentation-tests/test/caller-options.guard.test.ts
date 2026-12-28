import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// CALLER-OPTIONS GUARD (review round 22 item 1; made EXHAUSTIVE in round 23 item 3). An object argument a PUBLIC export receives
// belongs to the application: it may be a revoked Proxy, carry a throwing getter, or be a class instance whose settings are getters
// over #private fields. `readCallerOptions` (`@bugsee/util`, re-exported by `@bugsee/core` and `@bugsee/web-adapter`) is the ONE
// guarded read of it: once, never throwing, class getters read with the instance as receiver. Round 22 matched only entry-NAMED
// functions (`launch*`, `setup*`, `with*`…), and round 23 found app-facing helpers it never looked at (`reportNextError` rejected,
// `honoOnError` threw out of Hono's error path). So this guard no longer guesses which exports matter: it scans them ALL, and every
// raw read is either fixed or classified below, one line of reason each. A new export fails until it is one or the other.
//
// DEFINITIONS (the guard checks exactly these, nothing looser):
//  - a PUBLIC package is a `packages/*` package that is not `private`; its PUBLIC MODULES are the `.ts` files its `exports` map names
//    (every condition and subpath). Packages in INTERNAL_PACKAGES are not scanned (each with its reason).
//  - a PUBLIC EXPORT is every runtime name a public module exports: a declaration, `export { x }`, a relative re-export / `export *` of
//    the same package, and `export default` (a declaration or an expression). Its FUNCTIONS are: a function declaration, a `const`
//    arrow / function expression, a class's constructor, the functions a `const` factory call returns (`createServerLaunch(...)`),
//    and, for a call to a factory the guard cannot resolve (`defineNuxtPlugin(fn)`), the function arguments it is handed.
//  - every parameter of such a function is CHECKED, whatever its name, unless its declared type is plain: built only from primitive
//    keywords (`string`, `number`, `boolean`, `bigint`, `symbol`, `undefined`, `null`, `void`, `never`), literal types and function /
//    constructor types (an untyped parameter is checked unless its default is a primitive literal). `arguments[i]` is checked like a
//    parameter; any other use of `arguments` but `.length` is a raw read.
//  - a reference to a checked parameter is ALLOWED when it is the argument of `readCallerOptions(...)`, the operand of `typeof`, a side
//    of an identity comparison (`===`, `!==`, `==`, `!=`), the callee of a call (invoking the application's own function is not a
//    read of an options object), or passed WHOLE to a function the guard can resolve (same file, a relative import, or a `@bugsee/*`
//    package's public module) whose receiving parameter passes the same check, recursively. Anything else is a RAW READ: a property or
//    element access, a spread, a destructuring parameter, `in`, `instanceof`, `??`, a shorthand property, or a hand-off to a callee
//    the guard cannot resolve (a method, a third-party function).
// Every remaining raw read is listed in ALLOWED as `package:export#parameter` with its reason; each must still be an offender (a stale
// exception fails), and every INTERNAL package must still exist.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');

/**
 * Public packages that are not scanned, each with its reason: SDK building blocks whose exports are handed what a platform or adapter
 * entry already read through `readCallerOptions`, and build-time tools whose input is the application's build configuration (a throw
 * there is a visible build failure, not a host crash).
 */
const INTERNAL_PACKAGES: Readonly<Record<string, string>> = {
  '@bugsee/core': 'the kernel: handed the options a platform entry already read',
  '@bugsee/capture': 'capture installers the platform launches call with their resolved options',
  '@bugsee/util':
    'primitives (readCallerOptions itself) applied by the entries to their guarded copy',
  '@bugsee/protocol': 'wire encoders/sanitizers called by the SDK on SDK-built values',
  '@bugsee/trackers': 'runtime trackers the platform launches install with resolved options',
  '@bugsee/logger': 'internal logger, configured by the launches',
  '@bugsee/service': 'the internal DI container',
  '@bugsee/types': 'types only',
  '@bugsee/node-utils': 'node fs/http primitives the node launch composes with resolved options',
  '@bugsee/browser-utils':
    'browser transport/IndexedDB primitives the browser launch composes with resolved options',
  '@bugsee/adapter-kit': 'the adapters’ shared engine, handed the copy each adapter entry read',
  '@bugsee/bundler-plugin-core':
    'build time: bundler plugin core, input is the build configuration',
  '@bugsee/vite-plugin': 'build time: thin re-export of bundler-plugin-core',
  '@bugsee/webpack-plugin': 'build time: thin re-export of bundler-plugin-core',
  '@bugsee/babel-plugin-component-annotate':
    'build time: a Babel plugin, handed Babel’s own API object',
  '@bugsee/svelte-plugin-component-annotate': 'build time: a Svelte preprocessor',
};

/** `keys` → `reason`, each: a group of exceptions that share one reason. */
const allow = (reason: string, keys: readonly string[]): Record<string, string> =>
  Object.fromEntries(keys.map((key) => [key, reason]));

const REASON = {
  BUILD:
    'build time: the input is the build configuration, a throw is a visible build failure, never a host crash',
  THROWN: 'the thrown value being reported or probed, not an options bag',
  FRAMEWORK:
    'an object the framework or host hands in (app, router, request, context, component, DOM node, Electron module), not an options bag',
  SEAM: 'internal building block / composition seam: the SDK’s own callers hand it values the launch or an adapter already read once, guarded',
  DATA: 'the SDK-built value being encoded / converted / sanitized (a wire record, a span, a payload), not application options',
  CARRIER:
    'the optional carrier host (the application’s global object), resolved by the core’s carrier lookup',
  DOWNSTREAM:
    'guarded downstream: `resolveConfig` reads the object form through `readCallerOptions`; the scanner cannot follow the value through a local',
  ROUND22:
    'round 22 exception, guarded by hand (see the entry: own-key guarded copy, dependency-free preload, the callback form, an SDK-built callbacks object)',
  PRIMITIVE_ARGS:
    'parameters typed by the framework hook signature (strings), untyped only because the export is a factory call',
  SERVER_INSTRUMENT:
    'server-instrument.ts (owned elsewhere this round): the adapters hand it their guarded copy; a direct raw call is a known follow-up',
  EXPORTER:
    'read inside the async export call, whose failure is its documented rejection (never a synchronous throw into the OTel SDK)',
  CLIENT_HANDLE:
    'the launched client handle the app passes back (`withBugsee*(bugsee, …)`), not an options bag: never read at wrap time, every use per invocation (`getService`, `logException`, `flush`) inside the wrapper’s own try/catch or `neverThrow`',
} as const;

/** Raw reads kept ON PURPOSE, as `package:export#parameter` → why (one of REASON). Each is re-checked to still be an offender. */
const ALLOWED: Readonly<Record<string, string>> = {
  ...allow(REASON.BUILD, [
    '@bugsee/angular:parseArgs#argv',
    '@bugsee/angular:resolveAngularOutput#options',
    '@bugsee/angular:runCli#argv',
    '@bugsee/angular:runCli#io',
    '@bugsee/angular:uploadAngularSourcemaps#deps',
    '@bugsee/angular:uploadAngularSourcemaps#options',
    '@bugsee/astro:bugsee#options',
    '@bugsee/astro:clientInitScript#options',
    '@bugsee/astro:default#options',
    '@bugsee/astro:serverMiddlewareModule#options',
    '@bugsee/nextjs:withBugsee#deps',
    '@bugsee/nextjs:withBugsee#nextConfig',
    '@bugsee/nextjs:withBugsee#options',
    '@bugsee/nextjs:withJsProfilingDocumentPolicy#nextConfig',
    '@bugsee/nuxt:setupBugseeModule#nuxt',
    '@bugsee/nuxt:setupBugseeModule#options',
  ]),
  ...allow(REASON.THROWN, [
    '@bugsee/angular:reportAngularError#error',
    '@bugsee/nextjs:onRequestError#error',
    '@bugsee/nextjs:reportNextError#error',
    '@bugsee/node:defaultShouldReport#err',
    '@bugsee/node:reportServerThrown#err',
    '@bugsee/react:linkComponentStack#error',
    '@bugsee/react:reportReactError#error',
    '@bugsee/react:reportRouteError#error',
    '@bugsee/remix:bugseeOnError#error',
    '@bugsee/remix:captureRemixErrorBoundaryError#error',
    '@bugsee/remix:handleError#error',
    '@bugsee/solid:reportSolidError#error',
    '@bugsee/svelte:reportSvelteError#error',
    '@bugsee/vercel-edge:captureEdgeError#error',
    '@bugsee/vue:reportVueError#error',
    '@bugsee/web-adapter:reportError#error',
  ]),
  ...allow(REASON.FRAMEWORK, [
    '@bugsee/angular:routePatternFromSnapshot#root',
    '@bugsee/angular:setRouteNameFromRouter#router',
    '@bugsee/angular:viewNameFromSnapshot#root',
    '@bugsee/astro:injectTraceIntoResponse#response',
    '@bugsee/astro:onRequest#context',
    '@bugsee/astro:withJsProfilingDocumentPolicy#response',
    '@bugsee/cloudflare:cfAttributes#request',
    '@bugsee/cloudflare:cloudflareRequestAttributes#request',
    '@bugsee/cloudflare:instrumentDurableObject#durableObjectClass',
    '@bugsee/cloudflare:withBugsee#handlerOrEntrypoint',
    '@bugsee/electron:electronDisplays#BrowserWindow',
    '@bugsee/electron:electronDisplays#screen',
    '@bugsee/electron:electronWindowLayers#BrowserWindow',
    '@bugsee/electron:getCrashDumpsDirectory#app',
    '@bugsee/electron:getCrashDumpsDirectory#crashReporter',
    '@bugsee/elysia:setupElysia#app',
    '@bugsee/express:setupExpress#app',
    '@bugsee/express:setupExpressErrorHandler#app',
    '@bugsee/fastify:setupFastify#app',
    '@bugsee/hapi:setupHapi#server',
    '@bugsee/hono:setupHono#app',
    '@bugsee/koa:setupKoa#app',
    '@bugsee/nestjs:BugseeExceptionFilter#applicationRef',
    '@bugsee/nestjs:BugseeExceptionFilter#reported',
    '@bugsee/nestjs:BugseeInterceptor#reported',
    '@bugsee/nestjs:setupNest#app',
    '@bugsee/nextjs:onRequestError#context',
    '@bugsee/nextjs:onRequestError#request',
    '@bugsee/nuxt:installBugseeClient#nuxtApp',
    '@bugsee/nuxt:installBugseeNitro#nitroApp',
    '@bugsee/nuxt:installBugseeNitroEdge#nitroApp',
    '@bugsee/react:BugseeProfiler#props',
    '@bugsee/react:instrumentReactRouter#router',
    '@bugsee/react:instrumentRouterMatches#matches',
    '@bugsee/react:routePatternFromMatches#matches',
    '@bugsee/react:viewNameFromMatches#matches',
    '@bugsee/react:withBugseeErrorBoundary#Wrapped',
    '@bugsee/react:withBugseeErrorBoundary#boundaryProps',
    '@bugsee/react:withBugseeProfiler#Wrapped',
    '@bugsee/remix:addBugseeDocumentPolicy#responseHeaders',
    '@bugsee/remix:bugseeOnError#info',
    '@bugsee/remix:getBugseeMetaTagTransformer#body',
    '@bugsee/remix:handleError#args',
    '@bugsee/solid:routePatternFromSolidMatches#matches',
    '@bugsee/solid:setRouteNameFromSolidMatches#matches',
    '@bugsee/solid:viewNameFromSolidMatches#matches',
    '@bugsee/svelte:routeIdFromNavigation#navigation',
    '@bugsee/sveltekit:handle#{…}',
    '@bugsee/sveltekit:handleError#input',
    '@bugsee/vue:installBugseeErrorHandler#app',
    '@bugsee/vue:instrumentVueRouter#router',
    '@bugsee/vue:routePatternFromVueRoute#route',
    '@bugsee/vue:viewNameFromVueRoute#route',
  ]),
  ...allow(REASON.SEAM, [
    '@bugsee/browser:bindInputBlackout#gate',
    '@bugsee/browser:bindInputBlackout#source',
    '@bugsee/browser:boundMatchMedia#win',
    '@bugsee/browser:browserTraceEnvFrom#document',
    '@bugsee/browser:browserTraceEnvFrom#source',
    '@bugsee/browser:buildBrowserEnvironment#input',
    '@bugsee/browser:buildBrowserEnvironment#probe',
    '@bugsee/browser:componentNameFromElement#node',
    '@bugsee/browser:createBrowserFrameEnricher#asyncOrigin',
    '@bugsee/browser:createBrowserInputSource#env',
    '@bugsee/browser:createBrowserInteractionSource#env',
    '@bugsee/browser:createBrowserNavigationSource#env',
    '@bugsee/browser:createBrowserSystemEventsSource#env',
    '@bugsee/browser:createBrowserSystemTraceProducers#env',
    '@bugsee/browser:createBrowserReportProvider#deduper',
    '@bugsee/browser:createBrowserReportProvider#source',
    '@bugsee/browser:createBrowserReportSource#env',
    '@bugsee/browser:createCspViolationProvider#deduper',
    '@bugsee/browser:createCspViolationProvider#source',
    '@bugsee/browser:createCspViolationSource#env',
    '@bugsee/browser:createDomSnapshot#env',
    '@bugsee/browser:createNavigationApiProvider#source',
    '@bugsee/browser:createNavigationApiSource#env',
    '@bugsee/browser:createUiBreadcrumbProvider#blackout',
    '@bugsee/browser:createUiBreadcrumbProvider#source',
    '@bugsee/browser:createUiBreadcrumbSource#env',
    '@bugsee/browser:createUnhandledRejectionProvider#early',
    '@bugsee/browser:createUnhandledRejectionProvider#network',
    '@bugsee/browser:createUnhandledRejectionProvider#origins',
    '@bugsee/browser:createUnhandledRejectionProvider#win',
    '@bugsee/browser:createViewtreeSnapshotSource#env',
    '@bugsee/browser:createWindowErrorProvider#early',
    '@bugsee/browser:createWindowErrorProvider#network',
    '@bugsee/browser:createWindowErrorProvider#origins',
    '@bugsee/browser:createWindowErrorProvider#win',
    '@bugsee/browser:createWindowErrorProvider#workerSessions',
    '@bugsee/browser:describeTarget#node',
    '@bugsee/browser:describeNodeLabel#node',
    '@bugsee/browser:isMaskedTarget#node',
    '@bugsee/browser:generateDeviceId#env',
    '@bugsee/browser:navigationApiSourceFor#options',
    '@bugsee/browser:navigationApiSourceFor#win',
    '@bugsee/browser:navigationSourceFor#options',
    '@bugsee/browser:navigationSourceFor#win',
    '@bugsee/browser:nextTask#globals',
    '@bugsee/browser:readMetaTraceContinuation#env',
    '@bugsee/browser:realDeviceIdEnv#overrides',
    '@bugsee/browser:resolveBrowserDeviceId#env',
    '@bugsee/browser:respectingNetworkFilter#source',
    '@bugsee/browser:urlProducerDepsFor#options',
    '@bugsee/browser:urlProducerDepsFor#win',
    '@bugsee/bun:createBunServeInterceptor#options',
    '@bugsee/bun:createBunSystemProbe#versions',
    '@bugsee/electron:createCapturePageVideoSource#options',
    '@bugsee/electron:createDisplayVideoSource#options',
    '@bugsee/electron:createElectronMainControl#options',
    '@bugsee/electron:createElectronMainReceiver#options',
    '@bugsee/electron:createElectronNativeCrashSource#options',
    '@bugsee/electron:createElectronRendererCaptureStore#opts',
    '@bugsee/electron:createMediaRecorderVideoSource#options',
    '@bugsee/electron:createPixelVideoController#options',
    '@bugsee/integration-shims:createBreadcrumbsProviderShim#options',
    '@bugsee/integration-shims:createNoopCaptureProvider#options',
    '@bugsee/integration-shims:createNoopInterceptor#options',
    '@bugsee/integration-shims:createViewHierarchyProviderShim#options',
    '@bugsee/integration-shims:createXhrInterceptorShim#options',
    '@bugsee/nextjs:attachBugseeOtelProvider#processor',
    '@bugsee/node:buildNodeEnvironment#input',
    '@bugsee/node:buildNodeEnvironment#probe',
    '@bugsee/node:createCpuProfiler#options',
    '@bugsee/node:createEventLoopWatchdog#deps',
    '@bugsee/node:createHangDetectionProvider#deps',
    '@bugsee/node:createHttpServerInterceptor#options',
    '@bugsee/node:createNodeHttpInterceptor#options',
    '@bugsee/node:createNodeRequestContextStore#options',
    '@bugsee/node:createNodeRequestContextStore#storage',
    '@bugsee/node:createNodeSystemEventsSource#options',
    '@bugsee/node:createNodeSystemEventsSource#proc',
    '@bugsee/node:createNodeSystemTraceProducers#deps',
    '@bugsee/node:createProfilingController#deps',
    '@bugsee/node:createRequestScopedActiveSpanStore#options',
    '@bugsee/node:createRequestScopedActiveSpanStore#source',
    '@bugsee/node:createUncaughtExceptionProvider#enrichFrames',
    '@bugsee/node:createUncaughtExceptionProvider#isFatal',
    '@bugsee/node:createUncaughtExceptionProvider#proc',
    '@bugsee/node:createUncaughtExceptionProvider#slot',
    '@bugsee/node:createUnhandledRejectionProvider#enrichFrames',
    '@bugsee/node:createUnhandledRejectionProvider#isFatal',
    '@bugsee/node:createUnhandledRejectionProvider#origins',
    '@bugsee/node:createUnhandledRejectionProvider#proc',
    '@bugsee/node:createUnhandledRejectionProvider#slot',
    '@bugsee/node:launchCore#runtime',
    '@bugsee/node:reportServerThrown#client',
    '@bugsee/node:wrapFetchHandler#deferred',
    '@bugsee/opentelemetry:createTraceAssembler#deps',
    '@bugsee/performance:collectHttpSpans#deps',
    '@bugsee/performance:collectInteractions#deps',
    '@bugsee/performance:collectLongTasks#env',
    '@bugsee/performance:collectLongTasks#transaction',
    '@bugsee/performance:collectNavigationTiming#env',
    '@bugsee/performance:collectNavigationTiming#transaction',
    '@bugsee/performance:collectNavigations#deps',
    '@bugsee/performance:collectPageLoadVitals#api',
    '@bugsee/performance:collectPageLoadVitals#env',
    '@bugsee/performance:collectPageLoadVitals#options',
    '@bugsee/performance:collectResourceTiming#env',
    '@bugsee/performance:collectResourceTiming#transaction',
    '@bugsee/performance:createIdleTransaction#options',
    '@bugsee/performance:createPerformanceController#deps',
    '@bugsee/performance:createPerformanceExtension#options',
    '@bugsee/performance:createPerformanceSend#deps',
    '@bugsee/performance:createPerformanceUploader#deps',
    '@bugsee/performance:createTransaction#deps',
    '@bugsee/performance:createTransaction#options',
    '@bugsee/performance:createTransactionStore#options',
    '@bugsee/performance:onCLS#env',
    '@bugsee/performance:onCLS#opts',
    '@bugsee/performance:onFCP#env',
    '@bugsee/performance:onFCP#opts',
    '@bugsee/performance:onINP#env',
    '@bugsee/performance:onINP#opts',
    '@bugsee/performance:onLCP#env',
    '@bugsee/performance:onLCP#opts',
    '@bugsee/performance:onTTFB#env',
    '@bugsee/performance:onTTFB#opts',
    '@bugsee/performance:wirePerformance#options',
    '@bugsee/replay-canvas:createCanvasRecordConfig#options',
    '@bugsee/replay:canBuildCanvasWorker#policy',
    '@bugsee/replay:canBuildCanvasWorker#record',
    '@bugsee/replay:createReplayCaptureProvider#options',
    '@bugsee/replay:createReplayStreamEncoder#worker', // an internal seam (the SDK's own lazy gzip worker handle), not a caller's options bag
    '@bugsee/replay:registerReplay#client',
    '@bugsee/replay:registerReplay#fileEncoders',
    '@bugsee/replay:resolveReplayMaskingOptions#context',
    '@bugsee/replay:resolveReplayMaskingOptions#options',
    '@bugsee/vercel-edge:buildEdgeEnvironment#input',
    '@bugsee/vercel-edge:createEdgeUnhandledRejectionProvider#origins',
    '@bugsee/vercel-edge:createEdgeUnhandledRejectionProvider#target',
    '@bugsee/vercel-edge:rememberEdgeLaunch#carrier',
    '@bugsee/vercel-edge:rememberEdgeLaunch#launch',
    '@bugsee/vercel-edge:requestAttributes#request',
    '@bugsee/vercel-edge:resolveEdgeStore#client',
    '@bugsee/vercel-edge:resolveWaitUntil#ctx',
    '@bugsee/vercel-edge:runInEdgeContext#client',
    '@bugsee/web-adapter:isErrorLike#value',
    '@bugsee/web-adapter:isObtainableViewName#name',
    '@bugsee/web-adapter:plainRejectionValue#reason',
    '@bugsee/web-adapter:rejectionLabel#reason',
    '@bugsee/web-adapter:rejectionOf#reason',
    '@bugsee/web-adapter:setViewName#name',
    '@bugsee/web-adapter:unlocatedRejectionLine#value',
    '@bugsee/webview:collectSecureAreas#document',
    '@bugsee/webview:collectSecureAreas#shadow',
    '@bugsee/webview:collectSecureAreas#sink',
    '@bugsee/webview:createBridgeControl#opts',
    '@bugsee/webview:createHostBridge#opts',
    '@bugsee/webview:createHostBridgeCaptureStore#opts',
    '@bugsee/webview:createObscuringChannel#opts',
    '@bugsee/webview:createObscuringComposer#opts',
    '@bugsee/webview:createObscuringSource#opts',
    '@bugsee/webview:createWebViewReportPipeline#opts',
    '@bugsee/webworker:buildWorkerEnvironment#input',
    '@bugsee/webworker:buildWorkerEnvironment#probe',
  ]),
  ...allow(REASON.CLIENT_HANDLE, [
    '@bugsee/vercel-edge:withBugseeFetch#client',
    '@bugsee/webworker:withBugseeEvent#client',
  ]),
  ...allow(REASON.DATA, [
    '@bugsee/browser:chargingToWire#b',
    '@bugsee/browser:browserReportBreadcrumb#detail',
    '@bugsee/browser:browserReportKey#detail',
    '@bugsee/browser:cspViolationBreadcrumb#detail',
    '@bugsee/browser:cspViolationKey#detail',
    '@bugsee/browser:navigationActivationBreadcrumb#detail',
    '@bugsee/browser:navigationErrorBreadcrumb#detail',
    '@bugsee/electron:encodeControl#message',
    '@bugsee/electron:encodePixelVideo#payloads',
    '@bugsee/electron:encodeStreamEntry#entry',
    '@bugsee/node:evaluateHang#t',
    '@bugsee/node:sanitizeHardwareGpu#raw',
    '@bugsee/opentelemetry:consumedRootToTransaction#root',
    '@bugsee/opentelemetry:consumedRootToTransaction#spans',
    '@bugsee/opentelemetry:consumedSpanToSpanWire#span',
    '@bugsee/opentelemetry:fromOtlpStatus#status',
    '@bugsee/opentelemetry:readableSpanToConsumed#span',
    '@bugsee/opentelemetry:spanKindFor#attributes',
    '@bugsee/opentelemetry:toAnyValue#value',
    '@bugsee/opentelemetry:toKeyValues#attributes',
    '@bugsee/opentelemetry:toOtlpExportRequest#options',
    '@bugsee/opentelemetry:toOtlpExportRequest#transactions',
    '@bugsee/opentelemetry:toStatus#status',
    '@bugsee/opentelemetry:transactionToOtlpSpans#txn',
    '@bugsee/performance:asBytes#value',
    '@bugsee/performance:boundedBase64#bytes',
    '@bugsee/performance:flattenAttributes#attributes',
    '@bugsee/performance:hasDeviceIdAttribute#attributes',
    '@bugsee/performance:normalizeAttributeValue#span',
    '@bugsee/performance:normalizeAttributeValue#value',
    '@bugsee/performance:normalizeAttributes#attributes',
    '@bugsee/performance:normalizeAttributes#span',
    '@bugsee/performance:safeAnyValue#span',
    '@bugsee/performance:safeAnyValue#value',
    '@bugsee/performance:sanitizeSpan#span',
    '@bugsee/performance:serializeTransaction#transaction',
    '@bugsee/performance:stampDeviceIdOnWire#wire',
    '@bugsee/performance:stringifyAnyValue#value',
    '@bugsee/replay:encodeReplay#payloads',
    '@bugsee/web-adapter:recordRenderSpan#span',
    '@bugsee/webview:batchMessage#entries',
    '@bugsee/webview:encode#message',
    '@bugsee/webview:entryMessage#opts',
    '@bugsee/webview:frameMessage#opts',
    '@bugsee/webview:helloMessage#opts',
    '@bugsee/webview:reportMessage#opts',
    '@bugsee/webview:secureMessage#opts',
  ]),
  ...allow(REASON.CARRIER, [
    '@bugsee/performance:cancelPendingStopFinalizations#carrier',
    '@bugsee/browser:getStatus#carrier',
    '@bugsee/bugsee:getStatus#globalObj',
    '@bugsee/node:getStatus#carrier',
  ]),
  ...allow(REASON.DOWNSTREAM, [
    '@bugsee/cloudflare:instrumentDurableObject#config',
    '@bugsee/cloudflare:withBugsee#config',
  ]),
  ...allow(REASON.ROUND22, [
    '@bugsee/electron:createRendererControlHandler#options',
    '@bugsee/electron:registerBugseePreload#options',
    '@bugsee/webview:launch#options',
    '@bugsee/webview:launchWithSeams#rawOptions',
    '@bugsee/webworker:withBugseeEvent#options',
  ]),
  ...allow(REASON.PRIMITIVE_ARGS, [
    '@bugsee/nextjs:onRouterTransitionStart#href',
    '@bugsee/nextjs:onRouterTransitionStart#navigationType',
  ]),
  ...allow(REASON.SERVER_INSTRUMENT, [
    '@bugsee/node:getActiveServerSpan#options',
    '@bugsee/node:openServerContext#info',
    '@bugsee/node:openServerContext#options',
    '@bugsee/node:openServerRequest#info',
    '@bugsee/node:openServerRequest#options',
    '@bugsee/node:runServerRequest#info',
    '@bugsee/node:runServerRequest#options',
    '@bugsee/node:startServerSpan#info',
    '@bugsee/node:startServerSpan#options',
  ]),
  ...allow(REASON.EXPORTER, ['@bugsee/opentelemetry:createOtlpTraceExporter#options']),
};

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.ConstructorDeclaration;

interface Located {
  readonly file: string;
  readonly node: ts.Node;
}

export interface Entry {
  readonly key: string; // `package:exportedName#parameter`
  readonly where: string; // `relative/file.ts:line`
  readonly param: string;
  readonly problems: readonly string[];
}

/** Every leaf string of a package.json `exports` value. */
function exportLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) exportLeaves(v, out);
  }
  return out;
}

const isFunctionLike = (node: ts.Node): node is FunctionLike =>
  ts.isFunctionDeclaration(node) ||
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isConstructorDeclaration(node);

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false);

const PLAIN_KEYWORDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.StringKeyword,
  ts.SyntaxKind.NumberKeyword,
  ts.SyntaxKind.BooleanKeyword,
  ts.SyntaxKind.BigIntKeyword,
  ts.SyntaxKind.SymbolKeyword,
  ts.SyntaxKind.UndefinedKeyword,
  ts.SyntaxKind.NullKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.NeverKeyword,
]);

/** A type no object can satisfy (primitives, literals), or a function type: a parameter of it carries no options object. */
function isPlainType(type: ts.TypeNode): boolean {
  if (ts.isParenthesizedTypeNode(type)) return isPlainType(type.type);
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    return type.types.every(isPlainType);
  }
  if (ts.isLiteralTypeNode(type) || ts.isTemplateLiteralTypeNode(type)) return true;
  if (ts.isFunctionTypeNode(type) || ts.isConstructorTypeNode(type)) return true;
  return PLAIN_KEYWORDS.has(type.kind);
}

/** Whether a parameter is checked: everything but a plainly typed one (or an untyped one defaulting to a primitive literal). */
function isCheckedParameter(parameter: ts.ParameterDeclaration): boolean {
  if (parameter.dotDotDotToken) return true;
  if (parameter.type !== undefined) return !isPlainType(parameter.type);
  const init = parameter.initializer;
  if (init === undefined) return true;
  return !(
    ts.isStringLiteral(init) ||
    ts.isNumericLiteral(init) ||
    ts.isNoSubstitutionTemplateLiteral(init) ||
    init.kind === ts.SyntaxKind.TrueKeyword ||
    init.kind === ts.SyntaxKind.FalseKeyword ||
    init.kind === ts.SyntaxKind.NullKeyword
  );
}

/** Skip `as`, `satisfies`, `!` and parentheses around a node, upwards. */
function effectiveParent(node: ts.Node): { child: ts.Node; parent: ts.Node } {
  let child = node;
  let parent = node.parent;
  while (
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isParenthesizedExpression(parent)
  ) {
    child = parent;
    parent = parent.parent;
  }
  return { child, parent };
}

/** A function with its own `arguments` (an arrow function shares its parent's). */
const ownsArguments = (node: ts.Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

/**
 * The scanner. `overrides` replaces a file's text (repo-relative path → source), so a test can reintroduce a raw read without touching
 * the tree.
 */
export class CallerOptionsScanner {
  readonly #overrides: ReadonlyMap<string, string>;
  readonly #sources = new Map<string, ts.SourceFile>();
  readonly #packages = new Map<string, { dir: string; exports: unknown; private: boolean }>();
  readonly #memo = new Map<string, readonly string[]>();

  constructor(
    readonly root: string,
    overrides: ReadonlyMap<string, string> = new Map(),
  ) {
    this.#overrides = overrides;
    const packagesDir = join(root, 'packages');
    for (const dir of readdirSync(packagesDir)) {
      const manifest = join(packagesDir, dir, 'package.json');
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
        name: string;
        exports?: unknown;
        private?: boolean;
      };
      this.#packages.set(pkg.name, {
        dir: join(packagesDir, dir),
        exports: pkg.exports,
        private: pkg.private === true,
      });
    }
  }

  #source(file: string): ts.SourceFile {
    let source = this.#sources.get(file);
    if (source === undefined) {
      const text = this.#overrides.get(relative(this.root, file)) ?? readFileSync(file, 'utf8');
      source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      this.#sources.set(file, source);
    }
    return source;
  }

  /** The public modules of a package: the `.ts` files its `exports` names. */
  publicModules(name: string): string[] {
    const pkg = this.#packages.get(name);
    if (pkg === undefined) return [];
    return [
      ...new Set(
        exportLeaves(pkg.exports)
          .filter((leaf) => /\.tsx?$/.test(leaf))
          .map((leaf) => resolve(pkg.dir, leaf)),
      ),
    ];
  }

  /** The public packages, by name. */
  publicPackages(): string[] {
    return [...this.#packages]
      .filter(([, pkg]) => !pkg.private)
      .map(([name]) => name)
      .sort();
  }

  /** A module specifier imported by `from`, resolved to a source file (relative, or a `@bugsee/*` public module). */
  #resolveModule(from: string, spec: string): string | undefined {
    if (spec.startsWith('.')) {
      const base = resolve(dirname(from), spec.replace(/\.(?:m?js|ts)$/, ''));
      for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
        if (this.#overrides.has(relative(this.root, candidate)) || existsSync(candidate)) {
          return candidate;
        }
      }
      return undefined;
    }
    const match = /^(@bugsee\/[^/]+)(?:\/(.+))?$/.exec(spec);
    if (match === null) return undefined;
    const pkg = this.#packages.get(match[1] as string);
    if (pkg === undefined) return undefined;
    const subpath = match[2] === undefined ? '.' : `./${match[2]}`;
    const target = (pkg.exports as Record<string, unknown> | undefined)?.[subpath];
    // The `import` (or first) leaf: the node / default build, which is where the guard follows the call.
    const leaf = exportLeaves(target).find((l) => /\.tsx?$/.test(l));
    return leaf === undefined ? undefined : resolve(pkg.dir, leaf);
  }

  /** The declaration `name` names at the top level of `file` (following imports), or undefined. */
  #binding(file: string, name: string, seen: Set<string>): Located | undefined {
    const source = this.#source(file);
    for (const statement of source.statements) {
      if (
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name?.text === name &&
        (!ts.isFunctionDeclaration(statement) || statement.body !== undefined)
      ) {
        return { file, node: statement };
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === name &&
            declaration.initializer
          ) {
            return { file, node: declaration.initializer };
          }
        }
      }
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.name.text !== name) continue;
            const target = this.#resolveModule(file, statement.moduleSpecifier.text);
            if (target === undefined) return undefined;
            return this.#exported(target, (element.propertyName ?? element.name).text, seen);
          }
        }
      }
    }
    return undefined;
  }

  /** The declaration `file` exports as `name` (following re-exports), or undefined. */
  #exported(file: string, name: string, seen: Set<string>): Located | undefined {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const source = this.#source(file);
    for (const statement of source.statements) {
      if (name === 'default') {
        // `export default function f() {}` / `export default class {}`, and `export default <expression>`.
        if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
          hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
        ) {
          return { file, node: statement };
        }
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          return { file, node: statement.expression };
        }
      }
      const exported =
        hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
        !hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      if (exported) {
        const local = this.#binding(file, name, seen);
        if (
          local !== undefined &&
          ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
            ? statement.name?.text === name
            : ts.isVariableStatement(statement) &&
              statement.declarationList.declarations.some(
                (d) => ts.isIdentifier(d.name) && d.name.text === name,
              )) as boolean)
        ) {
          return local;
        }
      }
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const spec =
          statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        // `export *` is searched LAST: a module's own export of a name shadows a star re-export of it (ES module semantics).
        if (statement.exportClause === undefined || !ts.isNamedExports(statement.exportClause)) {
          continue;
        }
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly || element.name.text !== name) continue;
          const original = (element.propertyName ?? element.name).text;
          if (spec === undefined) return this.#binding(file, original, seen);
          const target = this.#resolveModule(file, spec);
          return target === undefined ? undefined : this.#exported(target, original, seen);
        }
      }
    }
    for (const statement of source.statements) {
      if (
        ts.isExportDeclaration(statement) &&
        !statement.isTypeOnly &&
        statement.exportClause === undefined &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const target = this.#resolveModule(file, statement.moduleSpecifier.text);
        const found = target === undefined ? undefined : this.#exported(target, name, seen);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  /** Every runtime name a public module exports (own declarations, `export default`, named and star re-exports of the package). */
  #exportedNames(file: string, seen = new Set<string>()): string[] {
    if (seen.has(file)) return [];
    seen.add(file);
    const names: string[] = [];
    for (const statement of this.#source(file).statements) {
      if (ts.isExportAssignment(statement) && !statement.isExportEquals) names.push('default');
      const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
      if (exported && hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
        names.push('default'); // `export default function f()`: exported as `default`, not `f`
      } else if (exported) {
        if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name
        ) {
          names.push(statement.name.text);
        }
        if (ts.isVariableStatement(statement)) {
          for (const d of statement.declarationList.declarations) {
            if (ts.isIdentifier(d.name)) names.push(d.name.text);
          }
        }
      }
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        if (statement.exportClause === undefined) {
          const spec = (statement.moduleSpecifier as ts.StringLiteral).text;
          // `export *` of ANOTHER package re-exports its entries; they are checked as that package's own.
          if (!spec.startsWith('.')) continue;
          const target = this.#resolveModule(file, spec);
          if (target !== undefined) names.push(...this.#exportedNames(target, seen));
        } else if (ts.isNamedExports(statement.exportClause)) {
          const spec = (statement.moduleSpecifier as ts.StringLiteral | undefined)?.text;
          // A named re-export of ANOTHER package is that package's entry, checked there.
          if (spec !== undefined && !spec.startsWith('.')) continue;
          for (const element of statement.exportClause.elements) {
            if (!element.isTypeOnly) names.push(element.name.text);
          }
        }
      }
    }
    return names;
  }

  /**
   * The functions a declaration stands for: itself, a class's constructor, what a factory call returns, or — for a factory the guard
   * cannot resolve — the functions it is handed (`defineNuxtPlugin(fn)`: the framework calls `fn`).
   */
  #functions(located: Located, seen: Set<string>): Array<{ file: string; fn: FunctionLike }> {
    const { file } = located;
    let node = located.node;
    while (
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isParenthesizedExpression(node)
    ) {
      node = node.expression;
    }
    if (isFunctionLike(node)) return [{ file, fn: node }];
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      return node.members
        .filter((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m))
        .filter((m) => m.body !== undefined)
        .map((fn) => ({ file, fn }));
    }
    if (ts.isIdentifier(node)) {
      const target = this.#binding(file, node.text, seen);
      return target === undefined ? [] : this.#functions(target, seen);
    }
    if (ts.isCallExpression(node)) {
      const factory = ts.isIdentifier(node.expression)
        ? this.#binding(file, node.expression.text, seen)
        : undefined;
      if (factory === undefined) {
        return node.arguments
          .filter((arg): arg is ts.ArrowFunction | ts.FunctionExpression => isFunctionLike(arg))
          .map((fn) => ({ file, fn }));
      }
      const out: Array<{ file: string; fn: FunctionLike }> = [];
      for (const { file: factoryFile, fn } of this.#functions(factory, seen)) {
        if (fn.body === undefined) continue;
        if (!ts.isBlock(fn.body)) {
          if (isFunctionLike(fn.body)) out.push({ file: factoryFile, fn: fn.body });
          continue;
        }
        const visit = (n: ts.Node): void => {
          if (isFunctionLike(n)) return; // a nested function's returns are not the factory's
          if (ts.isReturnStatement(n) && n.expression && isFunctionLike(n.expression)) {
            out.push({ file: factoryFile, fn: n.expression });
          }
          ts.forEachChild(n, visit);
        };
        ts.forEachChild(fn.body, visit);
      }
      return out;
    }
    return [];
  }

  /** The raw reads of parameter `index` of `fn` (empty: every reference is allowed). */
  #paramProblems(file: string, fn: FunctionLike, index: number, depth: number): readonly string[] {
    const memoKey = `${file}:${fn.pos}:${index}`;
    const memo = this.#memo.get(memoKey);
    if (memo !== undefined) return memo;
    this.#memo.set(memoKey, []); // a cycle is no new problem
    const problems = this.#computeParamProblems(file, fn, index, depth);
    this.#memo.set(memoKey, problems);
    return problems;
  }

  #at(file: string, node: ts.Node): string {
    const source = this.#source(file);
    return `${relative(this.root, file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  }

  #computeParamProblems(
    file: string,
    fn: FunctionLike,
    index: number,
    depth: number,
  ): readonly string[] {
    const parameter = fn.parameters[index];
    if (parameter === undefined) return []; // the callee ignores it
    if (parameter.dotDotDotToken) {
      return [`${this.#at(file, parameter)} collected into a rest parameter`];
    }
    if (!ts.isIdentifier(parameter.name)) {
      return [`${this.#at(file, parameter)} destructured parameter`];
    }
    const name = parameter.name.text;
    const problems: string[] = [];
    const visit = (node: ts.Node): void => {
      // A nested function that declares its own `name` shadows it.
      if (
        isFunctionLike(node) &&
        node !== fn &&
        node.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)
      ) {
        return;
      }
      if (ts.isIdentifier(node) && node.text === name && node !== parameter.name) {
        const problem = this.#classify(file, node, depth);
        if (problem !== undefined) problems.push(problem);
      }
      ts.forEachChild(node, visit);
    };
    if (fn.body !== undefined) visit(fn.body);
    return problems;
  }

  /** The raw reads of `fn`'s `arguments` object: `arguments[i]` is classified like a parameter, `.length` is allowed. */
  #argumentsProblems(file: string, fn: FunctionLike): readonly string[] {
    const problems: string[] = [];
    const visit = (node: ts.Node): void => {
      if (node !== fn && ownsArguments(node)) return; // its own `arguments`
      if (ts.isIdentifier(node) && node.text === 'arguments') {
        const { child, parent } = effectiveParent(node);
        if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
          // `x.arguments`: a property name, not the object
        } else if (
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === child &&
          parent.name.text === 'length'
        ) {
          // `arguments.length` reads nothing of the application's
        } else if (ts.isElementAccessExpression(parent) && parent.expression === child) {
          const problem = this.#classify(file, parent, 0);
          if (problem !== undefined) problems.push(`arguments[…]: ${problem}`);
        } else {
          problems.push(`${this.#at(file, node)} the \`arguments\` object handed on`);
        }
      }
      ts.forEachChild(node, visit);
    };
    if (fn.body !== undefined) ts.forEachChild(fn.body, visit);
    return problems;
  }

  /** Why the reference `node` is a raw read, or undefined when it is allowed. */
  #classify(file: string, node: ts.Expression, depth: number): string | undefined {
    const direct = node.parent;
    // Not a reference: a property NAME (`x.options`, `{ options: 1 }`) or a declaration name.
    if (ts.isPropertyAccessExpression(direct) && direct.name === node) return undefined;
    if (ts.isPropertyAssignment(direct) && direct.name === node) return undefined;
    // A type position (`typeof options` in a type) reads nothing at run time.
    if (
      ts.isTypeReferenceNode(direct) ||
      ts.isQualifiedName(direct) ||
      ts.isTypeQueryNode(direct)
    ) {
      return undefined;
    }
    const { child, parent } = effectiveParent(node);
    if (ts.isTypeOfExpression(parent)) return undefined;
    if (
      ts.isBinaryExpression(parent) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(parent.operatorToken.kind)
    ) {
      return undefined;
    }
    // Invoking the application's own function is not a read of an options object.
    if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.expression === child
    ) {
      return undefined;
    }
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      const callee = parent.expression;
      const calleeName = callee.getText();
      if (ts.isCallExpression(parent) && /(?:^|\.)readCallerOptions$/.test(calleeName)) {
        return undefined;
      }
      const args: readonly ts.Expression[] = parent.arguments ?? [];
      const index = args.indexOf(child as ts.Expression);
      if (!ts.isIdentifier(callee)) {
        return `${this.#at(file, node)} handed raw to \`${calleeName}\` (unresolvable)`;
      }
      const target = this.#binding(file, callee.text, new Set());
      const functions = target === undefined ? [] : this.#functions(target, new Set());
      if (functions.length === 0) {
        return `${this.#at(file, node)} handed raw to \`${calleeName}\` (unresolvable)`;
      }
      if (depth > 12) return `${this.#at(file, node)} handed raw too deep (\`${calleeName}\`)`;
      const inner = functions.flatMap(({ file: f, fn }) =>
        this.#paramProblems(f, fn, index, depth + 1),
      );
      return inner.length === 0
        ? undefined
        : `${this.#at(file, node)} handed raw to \`${calleeName}\`, which reads it: ${inner.join('; ')}`;
    }
    const what = ts.isPropertyAccessExpression(parent)
      ? 'property read'
      : ts.isElementAccessExpression(parent)
        ? 'element read'
        : ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)
          ? 'spread'
          : ts.SyntaxKind[parent.kind];
    return `${this.#at(file, node)} ${what}`;
  }

  /** Every checked parameter (and `arguments` use) of every function of every public export of every scanned public package. */
  entries(): Entry[] {
    const out: Entry[] = [];
    for (const pkgName of this.publicPackages()) {
      if (pkgName in INTERNAL_PACKAGES) continue;
      const seenKeys = new Set<string>();
      for (const module of this.publicModules(pkgName)) {
        for (const name of this.#exportedNames(module)) {
          const located = this.#exported(module, name, new Set());
          if (located === undefined) continue;
          for (const { file, fn } of this.#functions(located, new Set())) {
            const source = this.#source(file);
            const where = `${relative(this.root, file)}:${source.getLineAndCharacterOfPosition(fn.getStart(source)).line + 1}`;
            const push = (param: string, problems: () => readonly string[]): void => {
              const key = `${pkgName}:${name}#${param}`;
              const dedupe = `${key}|${where}`;
              if (seenKeys.has(dedupe)) return;
              seenKeys.add(dedupe);
              out.push({ key, where, param, problems: problems() });
            };
            fn.parameters.forEach((parameter, index) => {
              if (!isCheckedParameter(parameter)) return;
              const param = ts.isIdentifier(parameter.name) ? parameter.name.text : '{…}';
              push(param, () => this.#paramProblems(file, fn, index, 0));
            });
            const args = this.#argumentsProblems(file, fn);
            if (args.length > 0) push('arguments', () => args);
          }
        }
      }
    }
    return out;
  }
}

/** `key  where: problem` for every entry with a raw read that is not ALLOWED. */
export function offenders(entries: readonly Entry[]): string[] {
  return entries
    .filter((entry) => entry.problems.length > 0 && !(entry.key in ALLOWED))
    .map((entry) => `${entry.key} ${entry.where}: ${entry.problems.join('; ')}`);
}

/** `text` with the guarded read at `anchor` (a `<lhs> = readCallerOptions…(…);` statement) rewritten to a raw `<lhs> = givenOptions;`. */
function rawRead(text: string, anchor: string, lhs: string): string {
  const start = text.indexOf(anchor);
  const end = text.indexOf(');\n', start);
  if (start < 0 || end < 0) throw new Error(`anchor not found: ${anchor}`);
  return `${text.slice(0, start)}${lhs} = givenOptions;\n${text.slice(end + 3)}`;
}

/** The offenders of the tree with `file` (repo-relative) replaced by `text`. */
const offendersWith = (files: ReadonlyArray<readonly [string, string]>): string[] =>
  offenders(new CallerOptionsScanner(ROOT, new Map(files)).entries());

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');

describe('public exports read their object arguments only through readCallerOptions', () => {
  const entries = new CallerOptionsScanner(ROOT).entries();

  it('no public export reads an object argument raw (fix it, or classify it in ALLOWED)', () => {
    expect(offenders(entries)).toEqual([]);
  });

  it('scans every export, any parameter name (not vacuous)', () => {
    expect(entries.length).toBeGreaterThan(400);
    const keys = new Set(entries.map((e) => e.key));
    for (const key of [
      '@bugsee/node:relaunch#givenOptions',
      '@bugsee/bugsee:launch#givenOptions',
      '@bugsee/nextjs:reportNextError#givenOptions',
      '@bugsee/nextjs:reportNextError#error', // a parameter of any name, not only `options`
      '@bugsee/cloudflare:honoOnError#givenOptions',
      '@bugsee/react:createBugseeErrorHandlers#givenOptions',
      '@bugsee/nestjs:BugseeExceptionFilter#applicationRef', // a class constructor
      '@bugsee/astro:default#options', // `export default bugsee` (an identifier's binding, exported as `default`)
      '@bugsee/hono:bugseeHono#givenOptions',
    ]) {
      expect(keys, key).toContain(key);
    }
    // the guarded ones are seen as guarded (a broken classifier would flag everything, or nothing)
    expect(entries.filter((e) => e.problems.length === 0).length).toBeGreaterThan(120);
    // plain parameters are not entries: `launch(appToken: string, …)` checks its options, never its token
    expect(keys).not.toContain('@bugsee/node:launch#appToken');
  });

  it('every exception is still needed, and every unscanned package still exists (a stale one would silently widen the guard)', () => {
    const flagged = new Set(entries.filter((e) => e.problems.length > 0).map((e) => e.key));
    const stale = Object.keys(ALLOWED).filter((key) => !flagged.has(key));
    expect(stale).toEqual([]);
    const scanner = new CallerOptionsScanner(ROOT);
    const publicPackages = new Set(scanner.publicPackages());
    for (const pkg of Object.keys(INTERNAL_PACKAGES)) expect(publicPackages, pkg).toContain(pkg);
  });

  // The guard's own mutation check (round 23): each REAL guarded read, rewritten to a raw read, is reported under its own key.
  const REAL_ENTRIES: ReadonlyArray<
    readonly [file: string, anchor: string, lhs: string, key: string]
  > = [
    [
      'packages/bugsee/src/node.ts',
      "const options = readCallerOptions<BugseeNodeLaunchOptions>('relaunch'",
      'const options',
      '@bugsee/bugsee:relaunch#givenOptions',
    ],
    [
      'packages/nextjs/src/client.ts',
      "const options = readCallerOptions<ReportNextErrorOptions>('reportNextError'",
      'const options',
      '@bugsee/nextjs:reportNextError#givenOptions',
    ],
    [
      'packages/nextjs/src/client.ts',
      'const options = readCallerOptions<OnRouterTransitionStartOptions>(',
      'const options',
      '@bugsee/nextjs:createOnRouterTransitionStart#givenOptions',
    ],
    [
      'packages/cloudflare/src/hono.ts',
      'const options = readCallerOptions<HonoOnErrorOptions<C>>(',
      'const options',
      '@bugsee/cloudflare:honoOnError#givenOptions',
    ],
    [
      'packages/react/src/handlers.ts',
      'const options = readCallerOptions<BugseeRootErrorHandlerOptions>(',
      'const options',
      '@bugsee/react:createBugseeErrorHandlers#givenOptions',
    ],
    [
      'packages/react/src/report.ts',
      "const options = readCallerOptions<ReportReactErrorOptions>('reportReactError'",
      'const options',
      '@bugsee/react:reportReactError#givenOptions',
    ],
    [
      'packages/remix/src/client.ts',
      'const { getClient } = readCallerOptions<',
      'const { getClient }',
      '@bugsee/remix:captureRemixErrorBoundaryError#givenOptions',
    ],
    [
      'packages/adapter-kit/src/trace-data.ts',
      "const options = readCallerOptions<TraceDataOptions>('getTraceparent'",
      'const options',
      '@bugsee/nextjs:getBugseeTraceData#options', // through the hand-off into an unscanned package's module
    ],
    [
      'packages/svelte/src/render-span.ts',
      'const options = readCallerOptions<SvelteRenderSpanOptions>(',
      'const options',
      '@bugsee/svelte:startSvelteRenderSpan#givenOptions',
    ],
    [
      'packages/vue/src/render-mixin.ts',
      'const options = readCallerOptions<VueRenderMixinOptions>(',
      'const options',
      '@bugsee/vue:createBugseeVueRenderMixin#givenOptions',
    ],
    [
      'packages/angular/src/render-tracker.ts',
      'const options = readCallerOptions<AngularRenderTrackerOptions>(',
      'const options',
      '@bugsee/angular:createBugseeRenderTracker#givenOptions',
    ],
    [
      'packages/node/src/fetch-server-wrap.ts',
      "const options = readCallerOptions<ServerInstrumentOptions>('wrapFetchHandler'",
      'const options',
      '@bugsee/node:wrapFetchHandler#givenOptions',
    ],
    [
      'packages/opentelemetry/src/span-processor.ts',
      'const options = readCallerOptions<BugseeSpanProcessorOptions>(',
      'const options',
      '@bugsee/opentelemetry:createBugseeSpanProcessor#givenOptions',
    ],
    [
      'packages/express/src/setup.ts',
      "const options = readCallerOptions<SetupExpressOptions>('setupExpress'",
      'const options',
      '@bugsee/express:setupExpress#givenOptions',
    ],
  ];
  it.each(
    REAL_ENTRIES,
  )('probe: %s rewritten to read raw (%s) IS reported', (file, anchor, lhs, key) => {
    const text = read(file);
    const found = offendersWith([[file, rawRead(text, anchor, lhs)]]);
    expect(
      found.some((line) => line.startsWith(`${key} `)),
      found.join('\n'),
    ).toBe(true);
  });

  it('probe: a NEW export is reported until classified, whatever its form and parameter name', () => {
    const file = join('packages', 'hono', 'src', 'index.ts');
    const probes = [
      'export default (cfg: { a?: number }) => cfg.a;',
      'export const probeArrow = (settings: object) => ({ ...settings });',
      'export function probeArgs() { return (arguments[0] as { x: number }).x; }',
      'export function probeArgsSpread() { return Math.max(...(arguments as unknown as number[])); }',
      'export const probeFactory = defineProbe((ctx: { y: number }) => ctx.y);',
      'export class ProbeClass { constructor(o: { z: number }) { void o.z; } }',
      'export function probeUntyped(thing = {}) { return Object.keys(thing); }',
      // not reported: guarded, plain-typed, identity / typeof / invoking the caller's function, `arguments.length`
      "export function probeGuarded(options?: object) { return readCallerOptions('probe', options); }",
      'export function probeArgsGuarded() { return readCallerOptions("probe", arguments[0]); }',
      'export function probePlain(a: string, b: number | undefined, c: "x" | null, f: () => void) { f(); return a + b + c; }',
      'export function probeBenign(o?: object, cb?: () => void) { if (typeof o === "object" && o !== null) cb?.(); return arguments.length; }',
    ];
    const found = offendersWith([[file, `${read(file)}\n${probes.join('\n')}\n`]]);
    const keys = found.map((line) => line.slice(0, line.indexOf(' ')));
    expect(keys.sort()).toEqual(
      [
        '@bugsee/hono:default#cfg',
        '@bugsee/hono:probeArrow#settings',
        '@bugsee/hono:probeArgs#arguments',
        '@bugsee/hono:probeArgsSpread#arguments',
        '@bugsee/hono:probeFactory#ctx',
        '@bugsee/hono:ProbeClass#o',
        '@bugsee/hono:probeUntyped#thing',
      ].sort(),
    );
  });

  it('probe: a hand-off through a resolvable helper is followed; a destructuring helper, a spread and a method hand-off are reported', () => {
    const file = join('packages', 'bun', 'src', 'relaunch.ts');
    const helper = [
      'const helperSpread = (o: object) => ({ ...o });',
      'const helperDestructure = ({ carrier }: { carrier?: object }) => carrier;',
      'const helperGuarded = (o: unknown) => readCallerOptions("x", o);',
      'export const relaunchProbe = async (options?: object) => {',
      '  helperGuarded(options);',
      '  helperSpread(options as object);',
      '  helperDestructure(options as never);',
      '  console.log(options);',
      '  if (typeof options === "object" && options !== null) return;',
      '};',
    ].join('\n');
    const indexFile = join('packages', 'bun', 'src', 'index.ts');
    const found = offendersWith([
      [file, `${read(file)}\n${helper}\n`],
      [indexFile, `${read(indexFile)}\nexport { relaunchProbe } from './relaunch';\n`],
    ]);
    expect(found).toHaveLength(1);
    const [line] = found;
    expect(line).toMatch(/^@bugsee\/bun:relaunchProbe#options /);
    expect(line).toMatch(/handed raw to `helperSpread`, which reads it: .* spread/);
    expect(line).toMatch(
      /handed raw to `helperDestructure`, which reads it: .* destructured parameter/,
    );
    expect(line).toMatch(/handed raw to `console\.log` \(unresolvable\)/);
    expect(line).not.toMatch(/helperGuarded/);
    expect(line).not.toMatch(/BinaryExpression|TypeOfExpression/);
  });
});

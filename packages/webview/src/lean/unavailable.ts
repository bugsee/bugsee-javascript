/** What a lean stub throws when the injectable bundle reaches a core module it deliberately does not carry. */
export function leanUnavailable(module: string, name: string): never {
  throw new Error(
    `@bugsee/webview: ${module}.${name} is not part of the injectable bundle (it is a stub; the WebView hands reports to native and never assembles or persists bundles)`,
  );
}

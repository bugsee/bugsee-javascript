// The preload bridge. Under Electron's contextIsolation, a renderer's page world can't `require`
// electron, so the renderer→main sink is exposed from the PRELOAD context via contextBridge: it publishes
// `window.__bugseeElectron.post(raw)` which forwards to the main process over IPC. The app calls
// `registerBugseePreload(require('electron'))` in its preload — we take `contextBridge`+`ipcRenderer` as
// plain args so @bugsee/electron needs no `electron` dependency and this stays fully unit-testable.

/** The `window` global key the renderer's `resolveRendererPost` reads (must match launch-renderer.ts). */
export const BUGSEE_BRIDGE_KEY = '__bugseeElectron';
/** The IPC channel renderer→main capture is streamed on (must match the main receiver). */
export const BUGSEE_STREAM_CHANNEL = 'bugsee:stream';
/** The IPC channel renderer→main handshake (`hello`) is sent on (must match the main control manager). */
export const BUGSEE_HELLO_CHANNEL = 'bugsee:hello';
/** The IPC channel main→renderer control (pause/resume/flush/stop/session) is sent on (must match). */
export const BUGSEE_CONTROL_CHANNEL = 'bugsee:control';

/** The subset of Electron's `contextBridge` we use. */
export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}
/** The subset of Electron's `ipcRenderer` we use. */
export interface IpcRendererLike {
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  /** Electron's `ipcRenderer.removeListener`: used by the unsubscribe `onControl` returns (optional in fakes). */
  removeListener?(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

/** The API exposed into the renderer's main world as `window.__bugseeElectron`. */
export interface BugseeElectronBridge {
  /** Stream one encoded capture entry UP to the main process. */
  post(raw: string): void;
  /** Send the handshake request UP to the main process (prompts the `session` reply). */
  sendHello(raw: string): void;
  /**
   * Subscribe to main→renderer control messages (pause/resume/flush/stop/session). Returns an UNSUBSCRIBE: a
   * renderer re-run must be able to retire the previous client's handler, or every message runs twice.
   * (An older bridge returns nothing; the renderer then relies on its own stopped-client guard.)
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: an older bridge returns nothing (void) rather than undefined
  onControl(handler: (raw: string) => void): void | (() => void);
}

export interface RegisterBugseePreloadOptions {
  contextBridge: ContextBridgeLike;
  ipcRenderer: IpcRendererLike;
  /** Stream channel override (default {@link BUGSEE_STREAM_CHANNEL}). */
  channel?: string;
  /** Hello (handshake) channel override (default {@link BUGSEE_HELLO_CHANNEL}). */
  helloChannel?: string;
  /** Control channel override (default {@link BUGSEE_CONTROL_CHANNEL}). */
  controlChannel?: string;
  /** Exposed global key override (default {@link BUGSEE_BRIDGE_KEY}). */
  key?: string;
}

/**
 * Expose the Bugsee renderer↔main bridge into the page's main world. Call from an Electron preload:
 *   const { registerBugseePreload } = require('@bugsee/electron/preload');
 *   registerBugseePreload(require('electron'));
 */
export function registerBugseePreload(options: RegisterBugseePreloadOptions): void {
  // Each option read ONCE, guarded (review round 19, item 6): `null`, a revoked Proxy or a throwing getter must not throw out of the
  // app's preload (the rest of it would never run). An override that cannot be read falls back to its default; without a usable
  // `contextBridge` + `ipcRenderer` nothing is registered. A sandboxed preload has no sink to tell, and imports nothing to tell with.
  const field = <K extends keyof RegisterBugseePreloadOptions>(
    name: K,
  ): RegisterBugseePreloadOptions[K] | undefined => {
    try {
      return options[name];
    } catch {
      return undefined;
    }
  };
  const contextBridge = field('contextBridge');
  const ipcRenderer = field('ipcRenderer');
  const channel = field('channel') ?? BUGSEE_STREAM_CHANNEL;
  const helloChannel = field('helloChannel') ?? BUGSEE_HELLO_CHANNEL;
  const controlChannel = field('controlChannel') ?? BUGSEE_CONTROL_CHANNEL;
  const key = field('key') ?? BUGSEE_BRIDGE_KEY;
  if (!canSend(ipcRenderer)) {
    return;
  }
  const bridge: BugseeElectronBridge = {
    post(raw: string): void {
      ipcRenderer.send(channel, raw);
    },
    sendHello(raw: string): void {
      ipcRenderer.send(helloChannel, raw);
    },
    onControl(handler: (raw: string) => void): () => void {
      let subscribed = true;
      const listener = (_event: unknown, ...args: unknown[]): void => {
        const raw = args[0];
        if (subscribed && typeof raw === 'string') {
          handler(raw);
        }
      };
      ipcRenderer.on(controlChannel, listener);
      return (): void => {
        // Dead even where the IPC object cannot remove a listener.
        subscribed = false;
        ipcRenderer.removeListener?.(controlChannel, listener);
      };
    },
  };
  try {
    contextBridge?.exposeInMainWorld(key, bridge);
  } catch {
    // no bridge to expose through (a hostile `contextBridge`, or contextIsolation off): the renderer's sink stays a no-op
  }
}

/** True for an `ipcRenderer` the bridge can send and listen on (`send` and `on` are functions, read guarded). */
function canSend(ipcRenderer: IpcRendererLike | undefined): ipcRenderer is IpcRendererLike {
  try {
    return typeof ipcRenderer?.send === 'function' && typeof ipcRenderer.on === 'function';
  } catch {
    return false;
  }
}

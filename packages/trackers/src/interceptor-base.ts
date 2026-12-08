import type { Interceptor } from './contracts';
import { MultiKeyEmitterBase } from './emitter';

// Base for interceptors (sources). An interceptor owns a runtime hook and is itself a
// listenable emitter — components subscribe to its processing STAGES directly (no hub mediator). It is
// a process-global singleton; its global patch is installed only while ACTIVE and removed when idle.
//
// Activation = explicit start() OR subscriber presence (Android interception-coordinator behavior):
//   active = started || hasListeners.
// onActivate() installs the runtime hook (and wires it to fire `this.emit(stage, payload)`);
// onDeactivate() removes it. So a bare `interceptor.on('stage', fn)` lazily activates the hook, and
// dropping the last listener (with no explicit start) deactivates it — zero work + zero patching when
// nobody is listening. Subclasses are client-independent: they emit via their own emitter, not a hub.

export abstract class InterceptorBase<StageMap>
  extends MultiKeyEmitterBase<StageMap>
  implements Interceptor<StageMap>
{
  abstract readonly name: string;
  #started = false;
  #listenersActive = false;
  #active = false;
  #silent = 0;

  /**
   * Run `run` with this interceptor's events muted (nested runs too; restored even when it throws). For a probe through the
   * interceptor's own wrapper, made only to learn where its frames are: no listener may see that call as the application's.
   */
  protected silently(run: () => void): void {
    this.#silent++;
    try {
      run();
    } finally {
      this.#silent--;
    }
  }

  /** Inside {@link silently}: a wrapper skips capture work of its own (an id, a clock read) for the probe, not only the emit. */
  protected get silent(): boolean {
    return this.#silent > 0;
  }

  override emit<K extends keyof StageMap>(name: K, payload: StageMap[K]): void {
    if (this.#silent > 0) return;
    super.emit(name, payload);
  }

  /** Explicitly activate (the coordinator-driven half); idempotent. Stays active while subscribed. */
  start(): void {
    this.#started = true;
    this.#updateActive();
  }

  /** Explicitly deactivate; subscriber presence may keep it active. */
  stop(): void {
    this.#started = false;
    this.#updateActive();
  }

  protected override onActiveChange(active: boolean): void {
    this.#listenersActive = active;
    this.#updateActive();
  }

  #updateActive(): void {
    const next = this.#started || this.#listenersActive;
    if (next === this.#active) {
      return;
    }
    this.#active = next;
    if (next) {
      this.onActivate();
    } else {
      this.onDeactivate();
    }
  }

  /** Subclasses install the runtime hook here and wire it to fire `this.emit(stage, payload)`. */
  protected abstract onActivate(): void;

  /** Subclasses remove the runtime hook here (optional). */
  protected onDeactivate(): void {}
}

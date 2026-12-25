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

  /**
   * True while the interceptor is NOT active. A wrapper that was left installed because the page wrapped over it (see the leaf
   * interceptors' release) checks it and passes straight through: it captures nothing and alters nothing until it is re-adopted.
   */
  protected get inert(): boolean {
    return !this.#active;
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

  protected override onSubscribeFailed(hasListeners: boolean): void {
    // Only re-sync the presence flag: no activation attempt here (a second one inside the rollback would lose the first error).
    this.#listenersActive = hasListeners;
  }

  #updateActive(propagate = true): void {
    const next = this.#started || this.#listenersActive;
    if (next === this.#active) {
      return;
    }
    if (next) {
      this.#activate(propagate);
    } else {
      this.#active = false;
      this.onDeactivate();
    }
  }

  // A throwing onActivate must not leave the interceptor wedged "active" with a half-installed hook: undo whatever it
  // installed (onDeactivate, best effort) and stay inactive. The failure goes to the error seam once per attempt. Without
  // a seam it is not swallowed: the attempt made by the subscribe/start itself rethrows (the subscription is then undone) (as before, so a provider's start
  // fails visibly); a background retry (any later listener change) has no caller to tell and stays quiet.
  // The next listener change or start() retries; attempts only follow such calls, so reports are bounded.
  #activate(propagate: boolean): void {
    this.#active = true;
    try {
      this.onActivate();
    } catch (err) {
      this.#active = false;
      const reported = this.reportError(err);
      try {
        this.onDeactivate();
      } catch (rollbackErr) {
        this.reportError(rollbackErr);
      }
      if (!reported && propagate) throw err;
    }
  }

  protected override onListenerSetMutated(): void {
    // A no-op unless something still wants it active (started or subscribed) while it is not: then it retries.
    this.#updateActive(false);
  }

  /** Subclasses install the runtime hook here and wire it to fire `this.emit(stage, payload)`. */
  protected abstract onActivate(): void;

  /** Subclasses remove the runtime hook here (optional). */
  protected onDeactivate(): void {}
}

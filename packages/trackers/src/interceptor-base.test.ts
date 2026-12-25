import { describe, expect, it } from 'vitest';
import { InterceptorBase } from './interceptor-base';

interface Stages {
  tick: number;
}

class TestInterceptor extends InterceptorBase<Stages> {
  readonly name = 'test';
  activations = 0;
  deactivations = 0;
  protected onActivate(): void {
    this.activations += 1;
  }
  protected override onDeactivate(): void {
    this.deactivations += 1;
  }
  // expose emit so a test can drive a stage
  fireTick(n: number): void {
    this.emit('tick', n);
  }
  fireSilently(run: () => void): void {
    this.silently(run);
  }
  get isSilent(): boolean {
    return this.silent;
  }
  get isInert(): boolean {
    return this.inert;
  }
}

describe('InterceptorBase — silently (a probe through its own wrapper reaches no listener)', () => {
  it('mutes emit for the duration of the run, nested too, and restores it after (also after a throw)', () => {
    const ic = new TestInterceptor();
    const seen: number[] = [];
    ic.on('tick', (n) => seen.push(n));
    ic.fireTick(1);
    ic.fireSilently(() => {
      ic.fireTick(2);
      ic.fireSilently(() => ic.fireTick(3));
      ic.fireTick(4); // still muted: the outer run has not ended
    });
    ic.fireTick(5);
    expect(() =>
      ic.fireSilently(() => {
        throw new Error('probe');
      }),
    ).toThrow('probe');
    ic.fireTick(6);
    expect(seen).toEqual([1, 5, 6]);
    const states: boolean[] = [ic.isSilent];
    ic.fireSilently(() => states.push(ic.isSilent));
    states.push(ic.isSilent);
    expect(states).toEqual([false, true, false]);
  });
});

describe('InterceptorBase — explicit start/stop activation', () => {
  it('activates on start() and deactivates on stop()', () => {
    const ic = new TestInterceptor();
    ic.start();
    expect(ic.activations).toBe(1);
    ic.stop();
    expect(ic.deactivations).toBe(1);
  });

  it('start() is idempotent (does not re-activate)', () => {
    const ic = new TestInterceptor();
    ic.start();
    ic.start();
    expect(ic.activations).toBe(1);
  });

  it('stop() while idle does not deactivate', () => {
    const ic = new TestInterceptor();
    ic.stop();
    expect(ic.deactivations).toBe(0);
  });

  it('exposes the subclass name', () => {
    expect(new TestInterceptor().name).toBe('test');
  });

  it('uses the base default onDeactivate when a subclass does not override it', () => {
    class Minimal extends InterceptorBase<Stages> {
      readonly name = 'minimal';
      protected onActivate(): void {}
    }
    const ic = new Minimal();
    ic.start();
    expect(() => ic.stop()).not.toThrow();
  });
});

describe('InterceptorBase — subscriber-presence activation', () => {
  it('activates on the first subscriber and deactivates when the last leaves', () => {
    const ic = new TestInterceptor();
    const off = ic.on('tick', () => {});
    expect(ic.activations).toBe(1);
    off();
    expect(ic.deactivations).toBe(1);
  });

  it('stays active across an explicit stop() while a subscriber remains', () => {
    const ic = new TestInterceptor();
    ic.start();
    ic.on('tick', () => {});
    expect(ic.activations).toBe(1);
    ic.stop(); // subscriber still present → still active
    expect(ic.deactivations).toBe(0);
  });

  it('stays active across unsubscribe while explicitly started', () => {
    const ic = new TestInterceptor();
    ic.start();
    const off = ic.on('tick', () => {});
    off(); // still started → still active
    expect(ic.deactivations).toBe(0);
  });

  it('deactivates only when both the explicit start and the last subscriber are gone', () => {
    const ic = new TestInterceptor();
    ic.start();
    const off = ic.on('tick', () => {});
    expect(ic.activations).toBe(1);
    ic.stop();
    off();
    expect(ic.deactivations).toBe(1);
  });

  it('delivers stage events to subscribers (it is an emitter)', () => {
    const ic = new TestInterceptor();
    const seen: number[] = [];
    ic.on('tick', (n) => seen.push(n));
    ic.fireTick(1);
    ic.fireTick(2);
    expect(seen).toEqual([1, 2]);
  });

  it('does not re-activate on a second subscriber', () => {
    const ic = new TestInterceptor();
    ic.on('tick', () => {});
    const off2 = ic.on('tick', () => {});
    expect(ic.activations).toBe(1);
    off2();
    expect(ic.deactivations).toBe(0); // one subscriber remains
  });
});

describe('InterceptorBase — a failed activation is rolled back and retried', () => {
  // Models a window whose second addEventListener throws: the first listener is already installed when it does.
  class Flaky extends InterceptorBase<Stages> {
    readonly name = 'flaky';
    installed: string[] = [];
    failures = 0;
    attempts = 0;
    teardownThrows = false;
    protected onActivate(): void {
      this.attempts += 1;
      this.installed.push('a');
      if (this.failures > 0) {
        this.failures -= 1;
        throw new Error('second addEventListener failed');
      }
      this.installed.push('b');
    }
    protected override onDeactivate(): void {
      this.installed = [];
      if (this.teardownThrows) throw new Error('teardown failed');
    }
  }

  it('undoes the partial install, reports through the error seam, and does not throw at the subscriber', () => {
    const errors: unknown[] = [];
    const ic = new Flaky((e) => errors.push(e));
    ic.failures = 1;
    expect(() => ic.on('tick', () => {})).not.toThrow();
    expect(ic.installed).toEqual([]); // the 'a' that had been installed was rolled back
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('second addEventListener failed');
  });

  it('retries on the next subscriber and then stays active (no re-activation afterwards)', () => {
    const ic = new Flaky(() => {});
    ic.failures = 1;
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(1);
    const off2 = ic.on('tick', () => {});
    expect(ic.attempts).toBe(2);
    expect(ic.installed).toEqual(['a', 'b']);
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(2);
    off2();
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('reports once per failed attempt, and keeps retrying while it keeps failing', () => {
    const errors: unknown[] = [];
    const ic = new Flaky((e) => errors.push(e));
    ic.failures = 2;
    ic.on('tick', () => {});
    ic.on('tick', () => {});
    expect(errors).toHaveLength(2);
    ic.on('tick', () => {});
    expect(errors).toHaveLength(2);
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('leaks no listeners when the last subscriber leaves after a failure, and a later subscriber activates', () => {
    const ic = new Flaky(() => {});
    ic.failures = 1;
    const off = ic.on('tick', () => {});
    off();
    expect(ic.installed).toEqual([]);
    expect(ic.attempts).toBe(1); // leaving does not attempt anything
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(2);
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('retries a failed explicit start() on the next start() and is not wedged active', () => {
    const ic = new Flaky(() => {});
    ic.failures = 1;
    expect(() => ic.start()).not.toThrow();
    expect(ic.installed).toEqual([]);
    ic.start();
    expect(ic.installed).toEqual(['a', 'b']);
    expect(ic.attempts).toBe(2);
  });

  it('retries a failed explicit start() when a subscriber arrives', () => {
    const ic = new Flaky(() => {});
    ic.failures = 1;
    ic.start();
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(2);
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('does not retry after stop() once nothing wants it active', () => {
    const ic = new Flaky(() => {});
    ic.failures = 1;
    ic.start();
    ic.stop();
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(2); // only start() and the subscriber; stop() attempted nothing
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('reports a throwing rollback too, and still ends inactive and retryable', () => {
    const errors: string[] = [];
    const ic = new Flaky((e) => errors.push((e as Error).message));
    ic.failures = 1;
    ic.teardownThrows = true;
    ic.on('tick', () => {});
    expect(errors).toEqual(['second addEventListener failed', 'teardown failed']);
    ic.teardownThrows = false;
    ic.on('tick', () => {});
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('without an error seam the subscribe/start that triggered the failed attempt rethrows (still rolled back, retryable)', () => {
    const a = new Flaky();
    a.failures = 1;
    expect(() => a.on('tick', () => {})).toThrow('second addEventListener failed');
    expect(a.installed).toEqual([]);
    a.failures = 1;
    expect(() => a.on('tick', () => {})).toThrow(); // transition again: the failed subscription left nothing behind
    expect(a.installed).toEqual([]);
    a.on('tick', () => {});
    expect(a.installed).toEqual(['a', 'b']);
    const s = new Flaky();
    s.failures = 1;
    expect(() => s.start()).toThrow('second addEventListener failed');
    expect(s.installed).toEqual([]);
  });

  it('retries when a listener leaves while others remain', () => {
    const ic = new Flaky(() => {});
    ic.failures = 2;
    ic.on('tick', () => {});
    const off = ic.on('tick', () => {}); // second attempt also fails
    expect(ic.installed).toEqual([]);
    off(); // one listener remains: this unsubscribe retries, and now succeeds
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('a subscribe made from inside onActivate does not start a nested activation', () => {
    class Reentrant extends InterceptorBase<Stages> {
      readonly name = 're';
      attempts = 0;
      protected onActivate(): void {
        this.attempts += 1;
        const off = this.on('tick', () => {});
        off();
      }
    }
    const ic = new Reentrant();
    ic.on('tick', () => {});
    expect(ic.attempts).toBe(1);
  });

  it('a throwing subscribe leaves no orphan listener that a later retry would wake (on, once, onAny)', () => {
    for (const subscribe of [
      (ic: Flaky, fn: () => void) => ic.on('tick', fn),
      (ic: Flaky, fn: () => void) => ic.once('tick', fn),
      (ic: Flaky, fn: () => void) => ic.onAny(fn),
    ]) {
      const ic = new Flaky();
      ic.failures = 1;
      const seen: number[] = [];
      expect(() => subscribe(ic, () => seen.push(1))).toThrow();
      ic.start(); // activates for real; the failed subscription must not be registered
      ic.emit('tick', 1);
      expect(seen).toEqual([]);
    }
  });

  it('without a seam, a failed start() then a failing subscribe makes exactly one attempt and surfaces its error', () => {
    const ic = new Flaky();
    ic.failures = 1;
    expect(() => ic.start()).toThrow('second addEventListener failed');
    ic.failures = 1;
    expect(() => ic.on('tick', () => {})).toThrow('second addEventListener failed');
    expect(ic.attempts).toBe(2);
    expect(ic.installed).toEqual([]);
  });

  it('without a seam, a background retry (a non-crossing mutation) stays quiet even when it fails', () => {
    const ic = new Flaky();
    ic.failures = 1;
    expect(() => ic.start()).toThrow();
    ic.failures = 1;
    expect(() => ic.off('tick', () => {})).not.toThrow(); // retries quietly and fails again
    expect(ic.attempts).toBe(2);
    ic.off('tick', () => {}); // and this one succeeds
    expect(ic.installed).toEqual(['a', 'b']);
  });

  it('a throwing onDeactivate on the last unsubscribe propagates and does not re-install the hook', () => {
    const ic = new Flaky(() => {});
    const off = ic.on('tick', () => {});
    ic.teardownThrows = true;
    expect(() => off()).toThrow('teardown failed');
    expect(ic.attempts).toBe(1);
  });

  it('a listener added while the failing onActivate runs survives, and keeps the interceptor retryable', () => {
    class Reactive extends InterceptorBase<Stages> {
      readonly name = 'reactive';
      attempts = 0;
      protected onActivate(): void {
        this.attempts += 1;
        if (this.attempts === 1) {
          this.on('tick', () => {});
          throw new Error('first fails');
        }
      }
    }
    const ic = new Reactive();
    expect(() => ic.on('tick', () => {})).toThrow('first fails');
    expect(ic.attempts).toBe(1);
    ic.on('tick', () => {}); // a listener is present and nothing is active: this retries and succeeds
    expect(ic.attempts).toBe(2);
  });

  it('after a failed seamless subscribe the presence flag is re-synced: start()/stop() and a no-op mutation behave', () => {
    const a = new Flaky();
    a.failures = 1;
    expect(() => a.on('tick', () => {})).toThrow();
    a.start();
    expect(a.installed).toEqual(['a', 'b']);
    a.stop(); // nobody is subscribed any more: it must really deactivate
    expect(a.installed).toEqual([]);

    const b = new Flaky();
    b.failures = 1;
    expect(() => b.on('tick', () => {})).toThrow();
    b.off('tick', () => {}); // a no-op mutation must not retry on behalf of a listener that is gone
    expect(b.attempts).toBe(1);
    expect(b.installed).toEqual([]);
  });

  it('a throwing seam does not escape', () => {
    const b = new Flaky(() => {
      throw new Error('seam');
    });
    b.failures = 1;
    expect(() => b.on('tick', () => {})).not.toThrow();
  });
});

describe('InterceptorBase — inert (a wrapper that stayed installed after its release)', () => {
  it('is true until the interceptor activates, false while active (also during onActivate), true again after it deactivates', () => {
    const states: boolean[] = [];
    class Probe extends TestInterceptor {
      protected override onActivate(): void {
        states.push(this.isInert);
      }
    }
    const ic = new Probe();
    expect(ic.isInert).toBe(true);
    ic.start();
    expect(ic.isInert).toBe(false);
    ic.stop();
    expect(ic.isInert).toBe(true);
    const off = ic.on('tick', () => undefined); // subscriber presence activates too
    expect(ic.isInert).toBe(false);
    off();
    expect(ic.isInert).toBe(true);
    expect(states).toEqual([false, false]);
  });

  it('is true after an activation that threw', () => {
    class Failing extends TestInterceptor {
      protected override onActivate(): void {
        throw new Error('hook failed');
      }
    }
    const ic = new Failing();
    expect(() => ic.start()).toThrow('hook failed');
    expect(ic.isInert).toBe(true);
  });
});

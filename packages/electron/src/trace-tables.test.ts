import { TraceName } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  ELECTRON_MAIN_HEAP_TRACES,
  ELECTRON_PER_WINDOW_TRACES,
  ELECTRON_RENDERER_HOST_OWNED_TRACES,
  ELECTRON_RENDERER_NEVER_WRITES,
} from './trace-tables';

describe('Electron trace tables', () => {
  it('main heap is the three ram_js_heap_* names', () => {
    expect([...ELECTRON_MAIN_HEAP_TRACES]).toEqual([
      TraceName.RAM_JS_HEAP_TOTAL,
      TraceName.RAM_JS_HEAP_USED,
      TraceName.RAM_JS_HEAP_FREE,
    ]);
  });
  it('a renderer never writes displays, capture, thermal_state or the heap, whatever main declares', () => {
    expect([...ELECTRON_RENDERER_NEVER_WRITES].sort()).toEqual([
      'capture',
      'displays',
      'ram_js_heap_free',
      'ram_js_heap_total',
      'ram_js_heap_used',
      'thermal_state',
    ]);
    for (const heap of ELECTRON_MAIN_HEAP_TRACES)
      expect(ELECTRON_RENDERER_NEVER_WRITES).toContain(heap);
  });
  it('the pre-handshake default is the same set', () => {
    expect([...ELECTRON_RENDERER_HOST_OWNED_TRACES]).toEqual([...ELECTRON_RENDERER_NEVER_WRITES]);
  });

  it('the per-window rows (spec "Several windows in one session"), none of them device-level or main-owned', () => {
    expect([...ELECTRON_PER_WINDOW_TRACES].sort()).toEqual([
      'app_state',
      'fps',
      'main_thread_idle_ms',
      'main_thread_lag_ms',
      'orientation',
      'route',
      'storage_estimate',
      'url',
      'user_idle_state',
      'view',
    ]);
    for (const deviceLevel of [
      'battery',
      'charging',
      'connection',
      'ram_system_advertised',
      'battery_charging_time_s',
      'battery_discharging_time_s',
    ]) {
      expect(ELECTRON_PER_WINDOW_TRACES).not.toContain(deviceLevel);
    }
    for (const owned of ELECTRON_RENDERER_HOST_OWNED_TRACES) {
      expect(ELECTRON_PER_WINDOW_TRACES).not.toContain(owned);
    }
  });
});

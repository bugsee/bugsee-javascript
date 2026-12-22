import { afterEach, describe, expect, it, vi } from 'vitest';

const { useRuntimeConfig } = vi.hoisted(() => ({ useRuntimeConfig: vi.fn() }));
vi.mock('nuxt/server', () => ({ useRuntimeConfig }));
const { installBugseeNitroEdge } = vi.hoisted(() => ({ installBugseeNitroEdge: vi.fn() }));
vi.mock('@bugsee/nuxt/edge', () => ({ installBugseeNitroEdge }));

import edgePlugin from './nitro-plugin.edge.portable';

describe('the portable (nuxt/server) EDGE Nitro runtime plugin', () => {
  afterEach(() => {
    useRuntimeConfig.mockReset();
    installBugseeNitroEdge.mockReset();
  });

  it('is a plain default-exported plugin function (no nitropack import)', () => {
    expect(typeof edgePlugin).toBe('function');
  });

  it('installs the EDGE Bugsee on the Nitro app with the private `bugsee` runtime config', () => {
    const bugseeConfig = { appToken: 'tok', platformType: 'workers' };
    useRuntimeConfig.mockReturnValue({ bugsee: bugseeConfig, public: {} });
    const nitroApp = { hooks: { hook: vi.fn() } };

    edgePlugin(nitroApp);

    expect(installBugseeNitroEdge).toHaveBeenCalledTimes(1);
    expect(installBugseeNitroEdge.mock.calls[0]?.[0]).toBe(nitroApp);
    expect(installBugseeNitroEdge.mock.calls[0]?.[1]).toBe(bugseeConfig);
  });
});

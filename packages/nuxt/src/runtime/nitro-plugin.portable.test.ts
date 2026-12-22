import { afterEach, describe, expect, it, vi } from 'vitest';

const { useRuntimeConfig } = vi.hoisted(() => ({ useRuntimeConfig: vi.fn() }));
vi.mock('nuxt/server', () => ({ useRuntimeConfig }));
const { installBugseeNitro } = vi.hoisted(() => ({ installBugseeNitro: vi.fn() }));
vi.mock('@bugsee/nuxt/server', () => ({ installBugseeNitro }));

import nitroPlugin from './nitro-plugin.portable';

describe('the portable (nuxt/server) Nitro runtime plugin', () => {
  afterEach(() => {
    useRuntimeConfig.mockReset();
    installBugseeNitro.mockReset();
  });

  it('is a plain default-exported plugin function (no nitropack import)', () => {
    expect(typeof nitroPlugin).toBe('function');
  });

  it('installs Bugsee on the Nitro app with the private `bugsee` runtime config', () => {
    const bugseeConfig = { appToken: 'tok', environment: 'prod' };
    useRuntimeConfig.mockReturnValue({ bugsee: bugseeConfig, public: {} });
    const nitroApp = { hooks: { hook: vi.fn() } };

    nitroPlugin(nitroApp);

    expect(installBugseeNitro).toHaveBeenCalledTimes(1);
    expect(installBugseeNitro.mock.calls[0]?.[0]).toBe(nitroApp);
    expect(installBugseeNitro.mock.calls[0]?.[1]).toBe(bugseeConfig);
  });
});

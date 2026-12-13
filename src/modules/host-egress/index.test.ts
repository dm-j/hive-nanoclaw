import { describe, expect, it, vi } from 'vitest';

import { fetchRoute } from './index.js';

const config = (env: Record<string, string>, caCertificate = 'PEM') => ({ env, caCertificate, caCertificateContainerPath: '/x' });

describe('fetchRoute', () => {
  it('asks for the host identity and keeps the credential, replacing only host:port when a gateway address is given', async () => {
    const onecli = {
      ensureAgent: vi.fn().mockResolvedValue({}),
      getContainerConfig: vi.fn().mockResolvedValue(config({ HTTPS_PROXY: 'http://x:tok@host.docker.internal:10255' })),
    };
    const r = await fetchRoute(onecli as never, '127.0.0.1:10255');
    expect(onecli.ensureAgent).toHaveBeenCalledWith({ name: 'NanoClaw host', identifier: 'nanoclaw-host' });
    expect(onecli.getContainerConfig).toHaveBeenCalledWith({ agent: 'nanoclaw-host' });
    expect(r.ca).toBe('PEM');
    const u = new URL(r.proxyUri);
    expect([u.hostname, u.port, u.username, u.password]).toEqual(['127.0.0.1', '10255', 'x', 'tok']);
  });

  it('refuses when OneCLI gives no proxy or no CA, and refuses a malformed gateway address', async () => {
    const none = { ensureAgent: vi.fn(), getContainerConfig: vi.fn().mockResolvedValue(config({})) };
    await expect(fetchRoute(none as never, undefined)).rejects.toThrow(/no proxy address or CA/);
    const ok = { ensureAgent: vi.fn(), getContainerConfig: vi.fn().mockResolvedValue(config({ HTTPS_PROXY: 'http://x:t@h:1' })) };
    await expect(fetchRoute(ok as never, 'a b')).rejects.toThrow(/host:port/);
  });
});

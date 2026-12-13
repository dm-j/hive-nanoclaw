import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Agent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';

import { EgressDispatcher, parseHosts } from './egress.js';

describe('parseHosts', () => {
  it('takes hostnames, lowercases, dedupes, and drops anything else', () => {
    expect(parseHosts('API.Telegram.org, api.telegram.org,,discord.com')).toEqual({
      hosts: ['api.telegram.org', 'discord.com'],
      rejected: [],
    });
    expect(parseHosts('https://x.org,*.y.org,z.org:443,a b').rejected).toEqual(['https://x.org', '*.y.org', 'z.org:443', 'a b']);
    expect(parseHosts(undefined)).toEqual({ hosts: [], rejected: [] });
  });
});

describe('EgressDispatcher', () => {
  let target: http.Server;
  let proxy: http.Server;
  let targetPort: number;
  let proxyPort: number;
  const proxied: Array<{ url: string; auth: string | undefined }> = [];
  let previous: Dispatcher;
  let d: EgressDispatcher;

  beforeEach(async () => {
    proxied.length = 0;
    target = http.createServer((req, res) => res.end(`target:${req.url}`));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    targetPort = (target.address() as AddressInfo).port;
    // A CONNECT proxy (what the gateway is to HTTPS): records the tunnel asked for and the credential, then tunnels to the real target.
    proxy = http.createServer();
    proxy.on('connect', (req, clientSocket, head) => {
      proxied.push({ url: req.url ?? '', auth: req.headers['proxy-authorization'] });
      const up = net.connect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.write(head);
        up.pipe(clientSocket);
        clientSocket.pipe(up);
      });
      up.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => up.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    proxyPort = (proxy.address() as AddressInfo).port;
    previous = getGlobalDispatcher();
    d = new EgressDispatcher(['listed.test']);
    setGlobalDispatcher(d);
  });
  afterEach(async () => {
    setGlobalDispatcher(previous ?? new Agent());
    await d.close().catch(() => undefined);
    target.close();
    proxy.close();
  });

  it('refuses a listed host while the gateway route is not available, and never goes direct', async () => {
    await expect(fetch(`http://listed.test:${targetPort}/a`)).rejects.toThrow();
    expect(proxied).toHaveLength(0);
    expect(d.ready).toBe(false);
  });

  it('sends a listed host through the proxy, with the credential', async () => {
    d.setRoute({ proxyUri: `http://x:tok@127.0.0.1:${proxyPort}`, ca: '' });
    const res = await fetch(`http://listed.test:${targetPort}/bot123:abc/getMe`);
    expect(await res.text()).toBe('target:/bot123:abc/getMe');
    expect(proxied).toHaveLength(1);
    expect(proxied[0].url).toBe(`listed.test:${targetPort}`);
    expect(proxied[0].auth).toBe(`Basic ${Buffer.from('x:tok').toString('base64')}`);
  });

  it('leaves every other host alone (direct, not through the proxy)', async () => {
    d.setRoute({ proxyUri: `http://x:tok@127.0.0.1:${proxyPort}`, ca: '' });
    const res = await fetch(`http://127.0.0.1:${targetPort}/plain`);
    expect(await res.text()).toBe('target:/plain');
    expect(proxied).toHaveLength(0);
  });

  it('matches host names exactly (no suffix or prefix matching)', () => {
    expect(d.isListed('listed.test')).toBe(true);
    expect(d.isListed('LISTED.test')).toBe(true);
    expect(d.isListed('evil-listed.test')).toBe(false);
    expect(d.isListed('listed.test.evil.org')).toBe(false);
  });
});

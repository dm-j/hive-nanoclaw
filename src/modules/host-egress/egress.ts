/**
 * Host egress: outbound calls the NanoClaw host process makes to a DECLARED list of hosts go through the OneCLI gateway; everything else
 * goes direct, as before. (Hive: channel and provider secrets live in OneCLI, injected into the request by URL template, so the process
 * that calls the service must call it through the gateway. A channel adapter running in the host, such as Telegram's, is the first user.)
 *
 * Fails closed: a request to a listed host never goes direct. Until the gateway's configuration is available it is refused with an error.
 * Pure of OneCLI: `EgressDispatcher` takes the proxy address and CA as plain values (see index.ts for where they come from).
 */
import tls from 'node:tls';
import { Agent, Dispatcher, ProxyAgent } from 'undici';

/** `HIVE_EGRESS_HOSTS`: comma-separated hostnames, no scheme, no port, no wildcards. Anything else is dropped (and reported by the caller). */
export function parseHosts(raw: string | undefined): { hosts: string[]; rejected: string[] } {
  const hosts: string[] = [];
  const rejected: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const h = part.trim().toLowerCase();
    if (!h) continue;
    if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) hosts.push(h);
    else rejected.push(h);
  }
  return { hosts: [...new Set(hosts)], rejected };
}

export interface GatewayRoute {
  /** `http://user:pass@host:port`. Holds the host identity's access token: never log it. */
  proxyUri: string;
  /** PEM of the gateway's CA (it terminates TLS for the hosts it handles). */
  ca: string;
}

export class EgressNotReadyError extends Error {
  constructor(host: string) {
    super(`host egress: the OneCLI gateway is not available for ${host}; the request was not sent`);
    this.name = 'EgressNotReadyError';
  }
}

function hostOf(origin: unknown): string {
  try {
    return new URL(String(origin)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export class EgressDispatcher extends Dispatcher {
  private route: ProxyAgent | null = null;
  private readonly direct = new Agent();
  private readonly listed: Set<string>;

  constructor(hosts: string[]) {
    super();
    this.listed = new Set(hosts);
  }

  /** Install (or replace) the gateway route. The previous route is closed after in-flight requests finish. */
  setRoute(route: GatewayRoute | null): void {
    const old = this.route;
    this.route = route
      ? new ProxyAgent({ uri: route.proxyUri, requestTls: { ca: [route.ca, ...tls.rootCertificates] } })
      : null;
    if (old) void old.close().catch(() => undefined);
  }

  get ready(): boolean {
    return this.route !== null;
  }

  isListed(host: string): boolean {
    return this.listed.has(host.toLowerCase());
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatch(opts: any, handler: any): boolean {
    const host = hostOf(opts.origin);
    if (!this.listed.has(host)) return this.direct.dispatch(opts, handler);
    if (!this.route) throw new EgressNotReadyError(host);
    return this.route.dispatch(opts, handler);
  }

  async close(): Promise<void> {
    await Promise.all([this.direct.close(), this.route?.close()]);
  }

  async destroy(): Promise<void> {
    await Promise.all([this.direct.destroy(), this.route?.destroy()]);
  }
}

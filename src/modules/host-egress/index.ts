/**
 * Host egress module: when `HIVE_EGRESS_HOSTS` names hosts, requests the host process makes to them go through the OneCLI gateway as the
 * host's own OneCLI identity (`nanoclaw-host`). With the variable unset the module does nothing at all.
 *
 *   HIVE_EGRESS_HOSTS    comma-separated hostnames (e.g. api.telegram.org); written by hive-infra from the declared channels
 *   HIVE_EGRESS_GATEWAY  host:port where THIS process reaches the gateway's proxy port (containers use host.docker.internal; the host
 *                        process does not). Default: the address OneCLI hands out.
 *
 * Secrets: the proxy credential is held in memory only and is never logged. Fails closed (see egress.ts).
 */
import { OneCLI } from '@onecli-sh/sdk';
import { setGlobalDispatcher } from 'undici';

import { readEnvFile } from '../../env.js';
import { log } from '../../log.js';
import { EgressDispatcher, parseHosts, type GatewayRoute } from './egress.js';

const HOST_IDENTITY = 'nanoclaw-host';
const RETRY_MS = 30_000;
const FIRST_TRY_MS = 10_000;

/** The gateway route for the host identity, from OneCLI. `gateway` replaces the host:port of the proxy address when given. */
export async function fetchRoute(
  onecli: Pick<OneCLI, 'ensureAgent' | 'getContainerConfig'>,
  gateway: string | undefined,
): Promise<GatewayRoute> {
  await onecli.ensureAgent({ name: 'NanoClaw host', identifier: HOST_IDENTITY });
  const config = await onecli.getContainerConfig({ agent: HOST_IDENTITY });
  const raw = config.env.HTTPS_PROXY ?? config.env.https_proxy;
  if (!raw || !config.caCertificate) throw new Error('OneCLI returned no proxy address or CA for the host identity');
  const url = new URL(raw);
  if (gateway) {
    if (!/^[a-z0-9.-]+:\d{1,5}$/i.test(gateway)) throw new Error('HIVE_EGRESS_GATEWAY must be host:port');
    const g = new URL(`http://${gateway}`);
    url.hostname = g.hostname;
    url.port = g.port;
  }
  return { proxyUri: url.toString(), ca: config.caCertificate };
}

export async function installHostEgress(): Promise<EgressDispatcher | null> {
  const { hosts, rejected } = parseHosts(process.env.HIVE_EGRESS_HOSTS);
  if (rejected.length) log.warn('HIVE_EGRESS_HOSTS entries ignored (hostnames only)', { rejected });
  if (hosts.length === 0) return null;

  const env = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const onecli = new OneCLI({
    url: process.env.ONECLI_URL || env.ONECLI_URL,
    apiKey: process.env.ONECLI_API_KEY || env.ONECLI_API_KEY,
  });
  const gateway = process.env.HIVE_EGRESS_GATEWAY;
  const dispatcher = new EgressDispatcher(hosts);
  setGlobalDispatcher(dispatcher);

  const refresh = async (): Promise<boolean> => {
    try {
      dispatcher.setRoute(await fetchRoute(onecli, gateway));
      log.info('Host egress through the OneCLI gateway', { hosts });
      return true;
    } catch (err) {
      log.warn('Host egress: gateway not available yet; listed hosts are refused until it is', {
        hosts,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };
  const first = await Promise.race([refresh(), new Promise<boolean>((r) => setTimeout(() => r(false), FIRST_TRY_MS).unref())]);
  if (!first) {
    const timer = setInterval(() => {
      if (dispatcher.ready) return clearInterval(timer);
      void refresh().then((ok) => ok && clearInterval(timer));
    }, RETRY_MS);
    timer.unref();
  }
  return dispatcher;
}

await installHostEgress();

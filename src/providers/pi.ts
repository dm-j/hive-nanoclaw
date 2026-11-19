/**
 * Host-side config for the Pi provider (container/agent-runner/src/providers/pi.ts).
 *
 * The container needs three things from the host: where the model endpoint is (PrefixRouter), and who is asking, so the
 * router can log cache statistics by session and group and answer `/cache-status` for it. The endpoint is the operator's
 * setting (NANOCLAW_PI_BASE_URL in the host environment or .env); it is not guessed. Without it nothing is passed and the
 * container refuses to start a turn, which is what we want: a misconfigured Pi agent fails loudly instead of calling a default.
 */
import path from 'path';

import { readEnvFile } from '../env.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

const PASSTHROUGH = ['NANOCLAW_PI_BASE_URL', 'NANOCLAW_PI_API', 'NANOCLAW_PI_API_KEY'] as const;

registerProviderContainerConfig('pi', (ctx) => {
  const fromFile = readEnvFile([...PASSTHROUGH]);
  const env: Record<string, string> = {
    NANOCLAW_SESSION_ID: path.basename(ctx.sessionDir),
    NANOCLAW_AGENT_GROUP_ID: ctx.agentGroupId,
  };
  for (const key of PASSTHROUGH) {
    const value = ctx.hostEnv[key]?.trim() || fromFile[key]?.trim();
    if (value) env[key] = value;
  }
  return { env };
});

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
import { log } from '../log.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

/**
 * Debug capture of inference traffic (see container/agent-runner/src/providers/debug-tap.ts). Host-wide switch, off unless
 * NANOCLAW_DEBUG_INFERENCE=1. Files land in the session directory (`<session>/debug/inference`), mode 0600, newest 200 kept.
 * It writes conversation content to disk, so every spawn that has it on says so in the host log.
 */
export const DEBUG_INFERENCE_DIR = '/workspace/debug/inference';

const PASSTHROUGH = [
  'NANOCLAW_PI_BASE_URL',
  'NANOCLAW_PI_API',
  'NANOCLAW_PI_API_KEY',
  'NANOCLAW_PI_INPUT',
  'NANOCLAW_PI_IMAGE_MAX_PX',
  'NANOCLAW_VISION_DIR',
  'NANOCLAW_VISION_DETECTOR',
  'NANOCLAW_VISION_DETECTOR_URL',
  'NANOCLAW_VISION_DETECTOR_TIMEOUT_MS',
] as const;

registerProviderContainerConfig('pi', (ctx) => {
  const fromFile = readEnvFile([...PASSTHROUGH, 'NANOCLAW_DEBUG_INFERENCE']);
  const env: Record<string, string> = {
    NANOCLAW_SESSION_ID: path.basename(ctx.sessionDir),
    NANOCLAW_AGENT_GROUP_ID: ctx.agentGroupId,
  };
  for (const key of PASSTHROUGH) {
    const value = ctx.hostEnv[key]?.trim() || fromFile[key]?.trim();
    if (value) env[key] = value;
  }
  // The router is reached directly, not through the credential gateway's HTTP proxy (which the container is told to use for
  // everything else): the gateway sits on another network and would have to resolve the router's name itself.
  if (env.NANOCLAW_PI_BASE_URL) {
    try {
      env.NO_PROXY = env.no_proxy = new URL(env.NANOCLAW_PI_BASE_URL).hostname;
    } catch {
      /* an unparsable URL is reported by the provider when it is used */
    }
  }
  const debug = ctx.hostEnv.NANOCLAW_DEBUG_INFERENCE?.trim() || fromFile.NANOCLAW_DEBUG_INFERENCE?.trim();
  if (debug === '1') {
    env.NANOCLAW_DEBUG_INFERENCE_DIR = DEBUG_INFERENCE_DIR;
    log.warn(
      'DEBUG: inference traffic capture is ON for this session; conversation content is written to the session directory',
      { sessionDir: ctx.sessionDir },
    );
  }
  return { env };
});

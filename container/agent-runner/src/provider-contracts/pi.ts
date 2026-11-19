import { registerProviderContract } from '../providers/provider-registry.js';
import { PROVIDER_RUNTIME_CONTRACT_SEAM_VERSION, type ProviderRuntimeContract } from './registry.js';

/**
 * Runtime contract for the Pi provider (providers/pi.ts). Pi runs with its coding tools off and only NanoClaw's registered
 * tools, in-process, so there is no sandbox stance beyond the container. Text is delivered mid-turn (one `text` event per
 * assistant message); commands are XML-formatted, and there are no native admin commands.
 */
export const piRuntimeContract: ProviderRuntimeContract = {
  seamVersion: PROVIDER_RUNTIME_CONTRACT_SEAM_VERSION,
  configuration: {
    executionPolicy: { constant: { sandbox: 'none', builtinTools: 'off' } },
  },
  textDelivery: 'mid-turn-complete',
  commands: { formatting: 'xml' },
};

registerProviderContract('pi', piRuntimeContract);

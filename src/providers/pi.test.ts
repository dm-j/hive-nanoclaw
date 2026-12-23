import { describe, expect, it } from 'vitest';

import { getProviderContainerConfig } from './provider-container-registry.js';
import './pi.js';

describe('pi host config', () => {
  const ctx = (hostEnv: NodeJS.ProcessEnv) => ({
    sessionDir: '/data/v2-sessions/sess-42',
    agentGroupId: 'grp-7',
    groupDir: '/groups/lumen',
    selectedSkills: [],
    hostEnv,
  });

  it('passes identity and the configured endpoint', async () => {
    const r = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_PI_BASE_URL: 'http://router:3000' }));
    expect(r.env).toMatchObject({
      NANOCLAW_SESSION_ID: 'sess-42',
      NANOCLAW_AGENT_GROUP_ID: 'grp-7',
      NANOCLAW_PI_BASE_URL: 'http://router:3000',
      NO_PROXY: 'router',
      no_proxy: 'router',
    });
  });

  it('passes no endpoint when none is configured', async () => {
    const r = await getProviderContainerConfig('pi')!(ctx({}));
    expect(r.env?.NANOCLAW_PI_BASE_URL).toBeUndefined();
    expect(r.env?.NO_PROXY).toBeUndefined();
    expect(r.env?.NANOCLAW_SESSION_ID).toBe('sess-42');
  });

  it('debug capture is off unless NANOCLAW_DEBUG_INFERENCE=1, and then points at the session directory', async () => {
    const off = await getProviderContainerConfig('pi')!(ctx({}));
    expect(off.env?.NANOCLAW_DEBUG_INFERENCE_DIR).toBeUndefined();
    const on = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_DEBUG_INFERENCE: '1' }));
    expect(on.env?.NANOCLAW_DEBUG_INFERENCE_DIR).toBe('/workspace/debug/inference');
    const other = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_DEBUG_INFERENCE: 'true' }));
    expect(other.env?.NANOCLAW_DEBUG_INFERENCE_DIR).toBeUndefined();
  });

  it('passes the image size cap only when it is set', async () => {
    const r = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_PI_IMAGE_MAX_PX: '512' }));
    expect(r.env?.NANOCLAW_PI_IMAGE_MAX_PX).toBe('512');
    const none = await getProviderContainerConfig('pi')!(ctx({}));
    expect(none.env?.NANOCLAW_PI_IMAGE_MAX_PX).toBeUndefined();
  });

  it('passes the declared model input (images) only when it is set', async () => {
    const off = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_PI_BASE_URL: 'http://router:3000' }));
    expect(off.env?.NANOCLAW_PI_INPUT).toBeUndefined();
    const on = await getProviderContainerConfig('pi')!(ctx({ NANOCLAW_PI_INPUT: 'text,image' }));
    expect(on.env?.NANOCLAW_PI_INPUT).toBe('text,image');
  });

  it('passes the vision settings only when they are set', async () => {
    const on = await getProviderContainerConfig('pi')!(
      ctx({
        NANOCLAW_VISION_DIR: '/workspace/agent/images',
        NANOCLAW_VISION_DETECTOR_URL: 'http://det:9',
        NANOCLAW_VISION_DETECTOR: 'shim',
      }),
    );
    expect(on.env).toMatchObject({
      NANOCLAW_VISION_DIR: '/workspace/agent/images',
      NANOCLAW_VISION_DETECTOR_URL: 'http://det:9',
      NANOCLAW_VISION_DETECTOR: 'shim',
    });
    const off = await getProviderContainerConfig('pi')!(ctx({}));
    expect(off.env?.NANOCLAW_VISION_DIR).toBeUndefined();
    expect(off.env?.NANOCLAW_VISION_DETECTOR_URL).toBeUndefined();
  });
});

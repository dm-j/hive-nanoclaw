/**
 * Briefing module: the host's end of projected sessions' briefing path. A container asks (`brief_request`), the host asks the
 * Seeker over its socket and answers. See call.ts, and docs/projected-sessions.md in hive-vault-tools for the design.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { handleVaultAsk } from './ask.js';
import { handleBriefRequest } from './call.js';
import { handleWikiRead } from './read.js';

registerDeliveryAction(
  'brief_request',
  handleBriefRequest,
  unguarded('read-only: the Seeker returns a briefing for the text it is given and holds no state per agent'),
);
registerDeliveryAction(
  'wiki_read',
  handleWikiRead,
  unguarded(
    'read-only: a deterministic read of one vault path through the Seeker; projected groups only, rate limited, nothing generated',
  ),
);
registerDeliveryAction(
  'vault_ask',
  handleVaultAsk,
  unguarded('read-only: a cited answer from the vault through the Seeker; projected groups only, rate limited'),
);

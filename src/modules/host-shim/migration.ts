import { registerMigration } from '../../db/migrations/index.js';

registerMigration({
  version: 1,
  name: 'module:host-shim:grants',
  up: async (db) => {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS shim_grants (
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id),
        shim_id        TEXT NOT NULL,
        env            TEXT NOT NULL DEFAULT '{}',
        granted_by     TEXT,
        granted_at     TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, shim_id)
      )
    `);
  },
});

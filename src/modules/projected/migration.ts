import { registerMigration } from '../../db/migrations/index.js';

registerMigration({
  version: 1,
  name: 'module:projected:settings',
  up: async (db) => {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS projected_settings (
        agent_group_id TEXT PRIMARY KEY REFERENCES agent_groups(id),
        enabled        INTEGER NOT NULL DEFAULT 1,
        settings       TEXT NOT NULL DEFAULT '{}',
        updated_at     TEXT NOT NULL
      )
    `);
  },
});

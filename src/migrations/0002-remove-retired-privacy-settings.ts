import type { Migration } from '../database/migrations.js';

/**
 * Removes privacy settings Nithly no longer asks for (owner decision, 2026-12-23): each form
 * draft's purpose, lawful basis and privacy notice, and each workspace's business name and
 * privacy email. Nothing reads them any more.
 *
 * Published versions (`form_versions`) are left alone: they never change, and reads ignore the
 * retired keys there. Drafts are cleaned too when they're next saved.
 *
 * Destructive, so it never runs at startup: apply it with the owner's approval after a backup
 * (docs/runbooks/migrations.md). Safe to run again: each update only matches what still has them.
 */
const draftKeys = ['draft.privacy.purpose', 'draft.privacy.lawfulBasis', 'draft.privacy.notice'];
const settingsKeys = ['controllerName', 'privacyEmail'];

const holding = (keys: readonly string[]) => ({
  $or: keys.map((key) => ({ [key]: { $exists: true } })),
});
const removing = (keys: readonly string[]) => ({
  $unset: Object.fromEntries(keys.map((key) => [key, true as const])),
});

export const removeRetiredPrivacySettings: Migration = {
  id: '0002-remove-retired-privacy-settings',
  description:
    'Remove form drafts’ purpose, lawful basis and notice, and workspaces’ business name and privacy email',
  destructive: true,
  plan: async ({ db }) => {
    const [drafts, settings] = await Promise.all([
      db.collection('forms').countDocuments(holding(draftKeys)),
      db.collection('privacy_settings').countDocuments(holding(settingsKeys)),
    ]);
    return [
      `forms: remove purpose, lawful basis and notice from ${drafts} draft(s)`,
      `privacy_settings: remove business name and privacy email from ${settings} workspace(s)`,
    ];
  },
  apply: async ({ db }) => {
    await db.collection('forms').updateMany(holding(draftKeys), removing(draftKeys));
    await db
      .collection('privacy_settings')
      .updateMany(holding(settingsKeys), removing(settingsKeys));
  },
};

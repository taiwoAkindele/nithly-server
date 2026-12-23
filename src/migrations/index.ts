import type { Migration } from '../database/migrations.js';
import { baseline } from './0001-baseline-indexes.js';
import { removeRetiredPrivacySettings } from './0002-remove-retired-privacy-settings.js';

/**
 * Every migration, in the order it runs. Add new ones at the end, as `NNNN-what-it-does.ts`;
 * never edit, rename or reorder one that has been released. See docs/runbooks/migrations.md.
 */
export const migrations: readonly Migration[] = [baseline, removeRetiredPrivacySettings];

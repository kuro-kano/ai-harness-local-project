import { SETTINGS_DEFAULTS, SETTING_KEYS } from '@harness/shared';
import type { Db } from './client.ts';
import { settings } from './schema.ts';

/**
 * Inserts the default of every setting that has no row yet, so keys added in later
 * versions get seeded too. Existing values are never overwritten.
 */
export function seedSettings(db: Db): number {
  let inserted = 0;
  db.transaction((tx) => {
    for (const key of SETTING_KEYS) {
      const result = tx
        .insert(settings)
        .values({ key, valueJson: JSON.stringify(SETTINGS_DEFAULTS[key]) })
        .onConflictDoNothing()
        .run();
      inserted += result.changes;
    }
  });
  return inserted;
}

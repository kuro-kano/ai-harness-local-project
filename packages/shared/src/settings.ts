import { z } from 'zod';
import { AuthMode, PlannerEffort, ThemePreference } from './enums.ts';

/**
 * Rows of the `settings` table, seeded from DESIGN.md "Defaults & configuration".
 * Each key holds one JSON value. Things that are not settings (the workspace root, the
 * MCP file, the password) live in the environment or in config/.
 */
export const SettingsSchema = z.strictObject({
  'claude.auth_mode': AuthMode,
  'planner.model': z.string().min(1),
  'planner.effort': PlannerEffort,
  'planner.skip_by_default': z.boolean(),
  /** "plan ของฉันรวม Fable". While it is off, nothing starts a Fable model, because that can use paid credits. */
  'models.fable_included': z.boolean(),
  'budget.task_usd': z.number().positive().max(1000),
  'budget.daily_usd': z.number().positive().max(10000),
  'limits.five_hour_pause_pct': z.number().int().min(1).max(100),
  'limits.auto_resume': z.boolean(),
  'workers.max_per_plan': z.number().int().min(1).max(20),
  'sessions.max_concurrent': z.number().int().min(1).max(10),
  'sessions.auto_compact_window': z.number().int().min(100_000).max(1_000_000),
  'sessions.idle_close_minutes': z.number().int().min(1).max(1440),
  'ollama.job_model': z.string().min(1).nullable(),
  'ollama.worker_model': z.string().min(1).nullable(),
  'ollama.fallback_enabled': z.boolean(),
  'ui.theme': ThemePreference,
  'setup.completed': z.boolean(),
});
export type Settings = z.infer<typeof SettingsSchema>;
export type SettingKey = keyof Settings;

export const SETTINGS_DEFAULTS: Settings = {
  'claude.auth_mode': 'subscription',
  'planner.model': 'opus',
  'planner.effort': 'xhigh',
  'planner.skip_by_default': false,
  'models.fable_included': false,
  // Not below DEFAULT_SESSION_BUDGET_USD: a lower cap would stop a session before its own budget does.
  'budget.task_usd': 5,
  'budget.daily_usd': 5,
  'limits.five_hour_pause_pct': 85,
  'limits.auto_resume': true,
  'workers.max_per_plan': 5,
  'sessions.max_concurrent': 3,
  'sessions.auto_compact_window': 200_000,
  'sessions.idle_close_minutes': 10,
  'ollama.job_model': null,
  'ollama.worker_model': null,
  'ollama.fallback_enabled': true,
  'ui.theme': 'system',
  'setup.completed': false,
};

export const SETTING_KEYS = Object.keys(SettingsSchema.shape) as SettingKey[];

/** Body of PUT /api/settings: any subset of keys; unknown keys are rejected. */
export const SettingsPatch = SettingsSchema.partial();
export type SettingsPatch = z.infer<typeof SettingsPatch>;

/** Values shown read-only in Settings (DESIGN.md "Defaults & configuration"). */
export const FIXED_SETTINGS = {
  /** The workspace write lock relies on exactly one writer. */
  writersPerWorkspace: 1,
  fallbackModel: 'haiku',
  fallbackEffort: 'low',
  internalLanguage: 'English',
  workspacesRoot: '~/harness/workspaces',
  mcpConfigFile: 'config/mcp.json',
} as const;

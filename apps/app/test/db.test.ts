import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SETTINGS_DEFAULTS, SETTING_KEYS } from '@harness/shared';
import { MIGRATIONS_DIR, openDatabase } from '../src/db/client.ts';
import { plans, restores, sessions, tasks, usage } from '../src/db/schema.ts';
import { seedSettings } from '../src/db/seed.ts';
import { DEFAULT_MODELS_FILE, ModelsService } from '../src/services/models.ts';
import { SettingsService } from '../src/services/settings.ts';
import { silentLogger, tempDir } from './helpers.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Entries in drizzle/meta/_journal.json. */
const MIGRATIONS = 12;

const TABLES = [
  'approvals',
  'events',
  'harness_calls',
  'mailbox',
  'models',
  'permission_rules',
  'plan_limits',
  'planner_models',
  'planner_turns',
  'plans',
  'restores',
  'sessions',
  'settings',
  'tasks',
  'usage',
  'workspaces',
];

describe('database', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  function open() {
    const { dir, cleanup } = tempDir();
    const handle = openDatabase(path.join(dir, 'data', 'harness.db'));
    cleanups.push(() => {
      handle.sqlite.close();
      cleanup();
    });
    return { ...handle, dir };
  }

  it('creates every table from DESIGN.md through the migrations', () => {
    const { sqlite } = open();
    const rows = sqlite
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%' order by name")
      .all() as { name: string }[];
    expect(rows.map((r) => r.name)).toEqual(TABLES);
  });

  it('turns on WAL and foreign keys', () => {
    const { sqlite } = open();
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('runs migrations again without changes when reopened', () => {
    const { dir, sqlite } = open();
    sqlite.close();
    const again = openDatabase(path.join(dir, 'data', 'harness.db'));
    const count = again.sqlite.prepare('select count(*) as n from __drizzle_migrations').get() as { n: number };
    expect(count.n).toBe(MIGRATIONS);
    again.sqlite.close();
  });

  it('migrates a Phase 0 database: old usage rows count as gateway, sessions have no config yet', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const init = readFileSync(path.join(MIGRATIONS_DIR, '0000_init.sql'), 'utf8');
    old.exec(init);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run('p0', journal.entries[0]!.when);
    old.prepare("insert into usage (provider, model, cost_usd) values ('mock', 'mock-model', 1)").run();
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select().from(usage).all()).toMatchObject([{ source: 'gateway', costUsd: 1 }]);
    expect(db.select({ config: sessions.configJson }).from(sessions).all()).toEqual([]);
  });

  it('migrates a Phase 1 database: its tasks skipped the Planner, and a Planner token is unique', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 2)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    old.exec("insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort) values ('t1', 'Fix', 'Fix it', 'w', 'idle', 5, 'xhigh')");
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select().from(tasks).all()).toMatchObject([
      { id: 't1', plannerModel: null, plannerSdkSessionId: null, plannerTokenHash: null, plannerStatus: null, plannerErrorJson: null, plannerFinishedAt: null },
    ]);
    const insert = (id: string) =>
      sqlite.exec(
        `insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort, planner_token_hash) values ('${id}', 't', 'r', 'w', 'planning', 5, 'high', 'abc')`,
      );
    insert('t2');
    expect(() => insert('t3')).toThrow(/UNIQUE constraint failed: tasks.planner_token_hash/);
  });

  it('migrates a database of step 4: each usage row gets its kind', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 3)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    old.exec("insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort) values ('t1', 'Fix', 'Fix it', 'w', 'planning', 5, 'xhigh')");
    old.exec("insert into sessions (id, task_id, role, key, agent, provider, model, status, budget_usd) values ('s1', 't1', 'main', 'main', 'coder', 'anthropic', 'claude-sonnet-5-5', 'idle', 1)");
    const row = (task: string | null, session: string | null) =>
      old.prepare("insert into usage (task_id, session_id, source, provider, model) values (?, ?, 'sdk', 'anthropic', 'm')").run(task, session);
    row('t1', 's1');
    row('t1', null);
    row(null, null);
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select({ taskId: usage.taskId, sessionId: usage.sessionId, kind: usage.kind }).from(usage).all()).toEqual([
      { taskId: 't1', sessionId: 's1', kind: 'session' },
      { taskId: 't1', sessionId: null, kind: 'planner' },
      { taskId: null, sessionId: null, kind: 'limits_check' },
    ]);
  });

  it('migrates a database of step 6: a draft that ended with a plan ended when the plan was stored', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 4)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    const task = (id: string, status: string | null) =>
      old.prepare("insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort, planner_status) values (?, 't', 'r', 'w', 'planning', 5, 'xhigh', ?)").run(id, status);
    const turn = (taskId: string, role: string, planId: string | null, at: number) =>
      old.prepare('insert into planner_turns (id, task_id, role, content, plan_id, created_at) values (?, ?, ?, ?, ?, ?)').run(`${taskId}-${at}`, taskId, role, 'x', planId, at);
    task('ready', 'ready');
    for (const [id, version] of [['p1', 1], ['p2', 2]] as const) {
      old.prepare("insert into plans (id, task_id, version, json, status) values (?, 'ready', ?, '{}', 'proposed')").run(id, version);
    }
    turn('ready', 'user', null, 100);
    turn('ready', 'assistant', 'p1', 200);
    turn('ready', 'user', null, 300);
    turn('ready', 'assistant', 'p2', 400);
    task('stopped', 'stopped');
    turn('stopped', 'user', null, 100);
    task('failed', 'failed');
    turn('failed', 'user', null, 100);
    turn('failed', 'assistant', null, 200);
    task('drafting', 'drafting');
    turn('drafting', 'user', null, 100);
    task('skipped', null);
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(Object.fromEntries(db.select({ id: tasks.id, at: tasks.plannerFinishedAt }).from(tasks).all().map((t) => [t.id, t.at]))).toEqual({
      ready: 400,
      stopped: null,
      failed: null,
      drafting: null,
      skipped: null,
    });
  });

  it('migrates a database of step 7: no session and no plan has auto-accept', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 5)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    old.exec("insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort) values ('t1', 'Fix', 'Fix it', 'w', 'idle', 5, 'xhigh')");
    old.exec("insert into sessions (id, task_id, role, key, agent, provider, model, status, budget_usd) values ('s1', 't1', 'main', 'main', 'coder', 'anthropic', 'claude-sonnet-5-5', 'idle', 1)");
    old.exec("insert into plans (id, task_id, version, json, status) values ('p1', 't1', 1, '{}', 'approved')");
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select().from(sessions).all()).toMatchObject([{ id: 's1', autoAccept: false }]);
    expect(db.select().from(plans).all()).toMatchObject([{ id: 'p1', autoAcceptJson: null }]);
  });

  it('migrates a database whose restores do not say where they went', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 7)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    old.exec("insert into restores (workspace_id, files_json) values ('w', '[]')");
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select().from(restores).all()).toMatchObject([{ id: 1, filesJson: [], savedAs: null, restoredTo: null }]);
  });

  it('migrates a database from before a session could change its model: none waits for another one', () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = path.join(dir, 'harness.db');
    const old = new Database(file);
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
    old.exec('create table __drizzle_migrations (id integer primary key, hash text not null, created_at numeric)');
    for (const entry of journal.entries.slice(0, 11)) {
      old.exec(readFileSync(path.join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8'));
      old.prepare('insert into __drizzle_migrations (hash, created_at) values (?, ?)').run(entry.tag, entry.when);
    }
    old.exec("insert into workspaces (id, name) values ('w', 'shop')");
    old.exec("insert into tasks (id, title, request, workspace_id, status, budget_cap_usd, planner_effort) values ('t1', 'Fix', 'Fix it', 'w', 'idle', 5, 'xhigh')");
    old.exec("insert into sessions (id, task_id, role, key, agent, provider, model, status, budget_usd) values ('s1', 't1', 'main', 'main', 'coder', 'anthropic', 'claude-sonnet-5-5', 'idle', 1)");
    old.close();

    const { db, sqlite } = openDatabase(file);
    cleanups.push(() => sqlite.close());
    expect(db.select().from(sessions).all()).toMatchObject([{ id: 's1', model: 'claude-sonnet-5-5', nextModel: null }]);
  });

  it('seeds every default setting once and never overwrites', () => {
    const { db, sqlite } = open();
    expect(seedSettings(db)).toBe(SETTING_KEYS.length);
    sqlite.prepare("update settings set value_json = '7' where key = 'budget.task_usd'").run();
    expect(seedSettings(db)).toBe(0);
    const row = sqlite.prepare("select value_json from settings where key = 'budget.task_usd'").get() as { value_json: string };
    expect(row.value_json).toBe('7');
  });

  it('reads the seeded defaults back as typed settings', () => {
    const { db, dir } = open();
    seedSettings(db);
    const models = new ModelsService(path.join(dir, 'config', 'models.yaml'));
    models.ensureSeeded();
    const settings = new SettingsService(db, models, { problem: () => null }, { models: async () => [] }, silentLogger());
    expect(settings.getAll()).toEqual(SETTINGS_DEFAULTS);
    expect(settings.get('sessions.auto_compact_window')).toBe(200_000);
  });

  it('falls back to the default for a corrupt row', () => {
    const { db, sqlite, dir } = open();
    seedSettings(db);
    sqlite.prepare("update settings set value_json = '\"lots\"' where key = 'workers.max_per_plan'").run();
    const models = new ModelsService(path.join(dir, 'config', 'models.yaml'));
    models.ensureSeeded();
    const settings = new SettingsService(db, models, { problem: () => null }, { models: async () => [] }, silentLogger());
    expect(settings.get('workers.max_per_plan')).toBe(SETTINGS_DEFAULTS['workers.max_per_plan']);
  });
});

describe('models.yaml', () => {
  it('matches the models.yaml block in DESIGN.md', () => {
    const design = readFileSync(path.join(REPO_ROOT, 'docs', 'DESIGN.md'), 'utf8');
    const file = readFileSync(DEFAULT_MODELS_FILE, 'utf8');
    expect(design).toContain(file.trimEnd());
  });

  it('seeds config/models.yaml and lists the Claude models', () => {
    const { dir, cleanup } = tempDir();
    try {
      const models = new ModelsService(path.join(dir, 'models.yaml'));
      expect(models.ensureSeeded()).toBe(true);
      expect(models.ensureSeeded()).toBe(false);
      expect(models.byProvider('anthropic').map((m) => m.id)).toEqual([
        'claude-opus-5-6',
        'claude-sonnet-5-6',
        'claude-fable-5-2',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
        'claude-opus-4-8',
        'claude-opus-5',
        'claude-fable-5-1',
      ]);
      expect(models.byProvider('ollama')).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('names a model by its label, else by its ID, also when the file cannot be read', () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = path.join(dir, 'models.yaml');
      const models = new ModelsService(file);
      // No file yet.
      expect(models.label('claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
      models.ensureSeeded();
      expect(models.label('claude-sonnet-5-5')).toBe('Sonnet 5.5');
      expect(models.label('claude-made-up-1')).toBe('claude-made-up-1');
      // An Ollama entry that the wizard added has its name as the label.
      models.addOllamaModels(['qwen3:8b']);
      expect(models.label('ollama:qwen3:8b')).toBe('qwen3:8b');
      writeFileSync(file, 'models: [', 'utf8');
      // A new service, so that no read from before is kept.
      expect(new ModelsService(file).label('claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    } finally {
      cleanup();
    }
  });

  it('adds Ollama models and keeps the comments', () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = path.join(dir, 'models.yaml');
      const models = new ModelsService(file);
      models.ensureSeeded();
      const before = readFileSync(file, 'utf8');
      const comments = before.split('\n').filter((l) => l.trim().startsWith('#'));

      expect(models.addOllamaModels(['qwen3-coder:30b'])).toEqual(['ollama:qwen3-coder:30b']);
      expect(models.addOllamaModels(['qwen3-coder:30b'])).toEqual([]);

      const after = readFileSync(file, 'utf8');
      for (const line of comments) expect(after).toContain(line);
      expect(models.has('ollama:qwen3-coder:30b', 'ollama')).toBe(true);
      const entry = models.byProvider('ollama')[0];
      expect(entry).toMatchObject({ context: 65536, price: { input: 0, output: 0 } });
    } finally {
      cleanup();
    }
  });

  it.each([
    ['two spaces in front of the dash', '  ', '\n'],
    ['the dash at the start of the line, and Windows line ends', '', '\r\n'],
  ])('adds the entries that the file has not, and changes nothing else: %s', (_what, indent, eol) => {
    const { dir, cleanup } = tempDir();
    try {
      const file = path.join(dir, 'models.yaml');
      const mine = [
        '# my prices',
        'models:',
        `${indent}# the cheap one first`,
        `${indent}- id: claude-haiku-5-5`,
        `${indent}  provider: anthropic`,
        `${indent}  label: "My Haiku"   # my own name`,
        `${indent}  context: 1000`,
        `${indent}  price: {input: 9, cache_write_5m: 9, cache_write_1h: 9, cache_read: 9, output: 9} # not the real one`,
        '',
        'web_search_per_1000: 12 # dollars',
        '',
      ];
      writeFileSync(file, mine.join(eol));
      const models = new ModelsService(file);
      const added = models.addMissing(new Date(2026, 11, 30));
      expect(added).toContain('claude-opus-5-6');
      expect(added).not.toContain('claude-haiku-5-5');

      const after = readFileSync(file, 'utf8');
      // The bytes before and behind the new lines are the user's.
      const at = after.indexOf(`${indent}# เพิ่มโดย app`);
      const end = mine.slice(0, 8).join(eol) + eol;
      expect(after.slice(0, at)).toBe(end);
      expect(after.endsWith(mine.slice(8).join(eol))).toBe(true);
      expect(after.match(/# เพิ่มโดย app เมื่อ 2026-12-30/g)).toHaveLength(added.length);
      expect(after.split('\n').every((line, i, all) => i === all.length - 1 || line.endsWith('\r') === (eol === '\r\n'))).toBe(true);

      const seed = new ModelsService(DEFAULT_MODELS_FILE).load();
      const { models: list, web_search_per_1000 } = models.load();
      expect(web_search_per_1000).toBe(12);
      expect(list[0]).toMatchObject({ id: 'claude-haiku-5-5', label: 'My Haiku', price: { input: 9 } });
      expect(list.slice(1)).toEqual(seed.models.filter((m) => m.id !== 'claude-haiku-5-5'));
      // The next start has nothing to add.
      expect(models.addMissing(new Date())).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe(after);
    } finally {
      cleanup();
    }
  });

  it('leaves a list alone that it cannot add lines to', () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = path.join(dir, 'models.yaml');
      const text = 'models: [{ id: "ollama:x", provider: ollama, context: 1, price: { input: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, output: 0 } }]\nweb_search_per_1000: 10\n';
      writeFileSync(file, text);
      expect(() => new ModelsService(file).addMissing(new Date())).toThrow('one entry per line');
      expect(readFileSync(file, 'utf8')).toBe(text);
    } finally {
      cleanup();
    }
  });

  it('rejects an invalid file instead of guessing', () => {
    const { dir, cleanup } = tempDir();
    try {
      const file = path.join(dir, 'models.yaml');
      writeFileSync(file, 'models:\n  - id: x\n');
      expect(() => new ModelsService(file).load()).toThrow();
    } finally {
      cleanup();
    }
  });
});

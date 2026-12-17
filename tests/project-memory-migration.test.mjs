import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createBackup, restoreDatabaseFile, verifyBackup } from '../packages/backup/src/service.mjs';
import { CURRENT_SCHEMA_VERSION } from './helpers/current-schema.mjs';

test('clean install to 038 creates STRICT project memory tables, constraints, and indexes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pm-clean-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'clean.sqlite3');
  const db = new Database(dbPath, { migrationsDir: resolve('migrations') });
  t.after(() => db.close());

  assert.equal(db.getSchemaVersion(), CURRENT_SCHEMA_VERSION);
  assert.equal(db.quickCheck(), true);
  assert.deepEqual(db.foreignKeyCheck(), []);

  const profileCols = db.all('PRAGMA table_info(project_memory_profiles)').map((c) => c.name);
  assert.deepEqual(profileCols, [
    'workspace_id', 'project_name', 'project_code', 'mission_summary',
    'directions_json', 'terminology_json', 'agent_directives', 'auto_summary_json',
    'auto_sync_enabled', 'identity_locked', 'revision', 'last_synced_at',
    'updated_by_person_id', 'updated_at'
  ]);

  const entryCols = db.all('PRAGMA table_info(project_memory_entries)').map((c) => c.name);
  assert.deepEqual(entryCols, [
    'id', 'workspace_id', 'category', 'direction_key', 'title', 'content',
    'origin', 'pinned', 'status', 'confidence', 'evidence_json', 'source_fingerprint',
    'revision', 'created_by_person_id', 'updated_by_person_id', 'created_at', 'updated_at'
  ]);

  const indexes = db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_memory_entries'");
  assert.ok(indexes.some((i) => i.name === 'idx_project_memory_entries_fp'));
  assert.ok(indexes.some((i) => i.name === 'idx_project_memory_entries_ws_status'));

  const ws = ensureDefaultWorkspace(db).id;
  const now = new Date().toISOString();
  assert.throws(() => db.run(`
    INSERT INTO project_memory_entries(id, workspace_id, category, title, content, origin, created_at, updated_at)
    VALUES ('e_bad', ?, 'invalid_cat', 'T', 'C', 'admin', ?, ?)
  `, ws, now, now));

  // Multiple admin entries with empty source_fingerprint are allowed by partial unique index
  db.run(`
    INSERT INTO project_memory_entries(id, workspace_id, category, title, content, origin, source_fingerprint, created_at, updated_at)
    VALUES ('e1', ?, 'rule', 'R1', 'C1', 'admin', '', ?, ?),
           ('e2', ?, 'rule', 'R2', 'C2', 'admin', '', ?, ?)
  `, ws, now, now, ws, now, now);

  // Duplicate non-empty source_fingerprint in same workspace is rejected
  db.run(`
    INSERT INTO project_memory_entries(id, workspace_id, category, title, content, origin, source_fingerprint, created_at, updated_at)
    VALUES ('e3', ?, 'activity', 'A1', 'C3', 'auto', 'auto:fp:1', ?, ?)
  `, ws, now, now);
  assert.throws(() => db.run(`
    INSERT INTO project_memory_entries(id, workspace_id, category, title, content, origin, source_fingerprint, created_at, updated_at)
    VALUES ('e4', ?, 'activity', 'A2', 'C4', 'auto', 'auto:fp:1', ?, ?)
  `, ws, now, now));
});

test('037 → 038 upgrade preserves data, forced failure rolls back cleanly, repeated migrate & backup/restore pass', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pm-upgrade-'));
  const dbPath = join(root, 'source.sqlite3');
  const prior = join(root, 'prior');
  const migrationsDir = resolve('migrations');
  const migrationFile = '038_project_memory.sql';
  await mkdir(prior);
  for (const file of await readdir(migrationsDir)) {
    if (Number.parseInt(file, 10) <= 37) await copyFile(join(migrationsDir, file), join(prior, file));
  }

  let db = new Database(dbPath, { migrationsDir: prior });
  t.after(async () => {
    db?.close();
    await rm(root, { recursive: true, force: true });
  });

  const ws = ensureDefaultWorkspace(db).id;
  const now = new Date().toISOString();
  const { versionId } = registerDocument(db, {
    workspaceId: ws,
    title: 'План кафедры',
    originalName: 'plan.txt',
    detectedFormat: 'text',
    mediaType: 'text/plain',
    blob: { sha256: 'a'.repeat(64), sizeBytes: 12, storagePath: join(root, 'plan.txt') }
  });
  db.run(`
    INSERT INTO people(id, workspace_id, display_name, normalized_name, status, created_at, updated_at)
    VALUES ('p1', ?, 'Иванов И.И.', 'иванов и и', 'active', ?, ?)
  `, ws, now, now);
  db.run(`
    INSERT INTO plans(id, workspace_id, source_document_version_id, origin_kind, plan_kind, title, status, created_at, updated_at)
    VALUES ('pl1', ?, ?, 'document', 'department', 'План работы', 'active', ?, ?)
  `, ws, versionId, now, now);

  const snapshot = () => [
    db.get('SELECT * FROM workspaces WHERE id = ?', ws),
    db.get('SELECT * FROM document_versions WHERE id = ?', versionId),
    db.get("SELECT * FROM people WHERE id = 'p1'"),
    db.get("SELECT * FROM plans WHERE id = 'pl1'")
  ].map((row) => ({ ...row }));
  const before = snapshot();

  // Forced-failure rollback test
  const schemaBefore = db.all('SELECT name, sql FROM sqlite_master ORDER BY name');
  const rawSql = await readFile(join(migrationsDir, migrationFile), 'utf8');
  await writeFile(join(prior, migrationFile), `${rawSql}\nSELECT * FROM forced_project_memory_failure;`);
  assert.throws(() => db.migrate(prior), /forced_project_memory_failure/u);
  assert.equal(db.getSchemaVersion(), 37);
  assert.deepEqual(db.all('SELECT name, sql FROM sqlite_master ORDER BY name'), schemaBefore);
  assert.deepEqual(snapshot(), before);

  // Real upgrade & repeated migration
  db.migrate(migrationsDir);
  db.migrate(migrationsDir);

  db.run(`
    INSERT INTO project_memory_profiles(workspace_id, project_name, project_code, mission_summary, agent_directives, revision, updated_at)
    VALUES (?, 'Кафедра метеорологии', '52kaf', 'Профиль', 'Учитывать дисциплины', 1, ?)
  `, ws, now);
  db.run(`
    INSERT INTO project_memory_entries(id, workspace_id, category, direction_key, title, content, origin, pinned, status, created_at, updated_at)
    VALUES ('pm1', ?, 'rule', 'science', 'Публикации ВАК', 'Отмечать журналы ВАК', 'admin', 1, 'active', ?, ?)
  `, ws, now, now);

  function verify() {
    assert.equal(db.getSchemaVersion(), CURRENT_SCHEMA_VERSION);
    assert.equal(db.quickCheck(), true);
    assert.deepEqual(db.foreignKeyCheck(), []);
    assert.deepEqual(snapshot(), before);
    assert.equal(db.get('SELECT project_name FROM project_memory_profiles WHERE workspace_id = ?', ws).project_name, 'Кафедра метеорологии');
    assert.equal(db.get("SELECT title FROM project_memory_entries WHERE id = 'pm1'").title, 'Публикации ВАК');
  }
  verify();

  db.close();
  db = null;

  const { archivePath } = await createBackup({
    databasePath: dbPath,
    dataDir: root,
    backupDir: join(root, 'backups'),
    includeApplication: false
  });
  assert.equal((await verifyBackup({ archivePath })).status, 'ok');
  const restoredPath = join(root, 'restored.sqlite3');
  await restoreDatabaseFile({ archivePath, targetDatabasePath: restoredPath, apply: true });
  db = new Database(restoredPath, { readonly: true });
  verify();
});

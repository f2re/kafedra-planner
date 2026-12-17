import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createBackup, verifyBackup, restoreDatabaseFile } from '../packages/backup/src/service.mjs';
import { CURRENT_SCHEMA_VERSION } from './helpers/current-schema.mjs';

test('034 → темы, отбор планов и исправления. Откат при сбое, повторное обновление и восстановление', async t => {
  const root = await mkdtemp(join(tmpdir(), 'intake-upgrade-'));
  const path = join(root, 'source.sqlite3');
  const prior = join(root, 'prior');
  const migrations = resolve('migrations');
  await mkdir(prior);
  for (const file of await readdir(migrations)) {
    if (Number.parseInt(file, 10) <= 34) await copyFile(join(migrations, file), join(prior, file));
  }
  let db = new Database(path, { migrationsDir: prior });
  t.after(async () => { db?.close(); await rm(root, { recursive: true, force: true }); });
  const ws = ensureDefaultWorkspace(db).id;
  const { versionId } = registerDocument(db, { workspaceId: ws, title: 'Группа', originalName: 'group.csv',
    detectedFormat: 'text', mediaType: 'text/csv', blob: { sha256: '1'.repeat(64), sizeBytes: 5, storagePath: join(root, 'group.csv') } });
  const now = new Date().toISOString();
  db.run("INSERT INTO academic_groups VALUES ('g', ?, 'М1', 'м1', 'М1', ?, ?)", ws, now, now);
  db.run("INSERT INTO academic_periods VALUES ('p', ?, '2026/2027', 1, ?)", ws, now);
  db.run("INSERT INTO academic_students VALUES ('s', ?, 'Иванов', 'иванов', ?, ?)", ws, now, now);
  db.run("INSERT INTO academic_group_memberships VALUES ('m', ?, 'g', 'p', 's', '1', ?, '{}', ?)", ws, versionId, now);
  db.run("INSERT INTO academic_disciplines VALUES ('d', ?, 'Климат', 'климат', ?, ?)", ws, now, now);
  db.run(`INSERT INTO academic_grade_imports(id,workspace_id,source_document_version_id,source_name,group_id,period_id,
    idempotency_key,request_hash,profile_hash,processing_status,is_current,profile_json,created_at,updated_at)
    VALUES ('i',?,?,'group.csv','g','p','key','hash','profile','completed',1,'{}',?,?)`, ws, versionId, now, now);
  db.run("INSERT INTO academic_grade_import_disciplines VALUES ('c','i','d',2,'Климат','B1',?)", now);
  db.run(`INSERT INTO academic_grade_records VALUES ('r',?,'i','m','d','отл','excellent',5,'text','accepted',
    NULL,'Лист','B2',2,2,'{"cell":"B2"}',?)`, ws, now);
  const snapshot = () => [
    db.get('SELECT * FROM document_versions'),
    db.get("SELECT * FROM academic_grade_imports WHERE id='i'"),
    db.get("SELECT * FROM academic_grade_import_disciplines WHERE id='c'"),
    db.get("SELECT * FROM academic_grade_records WHERE id='r'")
  ].map(row => ({ ...row }));
  const original = snapshot();
  for (const file of ['035_academic_topics.sql', '036_plan_relevance.sql', '037_ocr_corrections.sql']) {
    const source = await readFile(join(migrations, file), 'utf8');
    const schema = () => db.all('SELECT name,sql FROM sqlite_master ORDER BY name');
    const previous = schema();
    await writeFile(join(prior, file), source + '\nSELECT * FROM forced_intake_failure;');
    assert.throws(() => db.migrate(prior), /forced_intake_failure/u);
    assert.deepEqual(schema(), previous);
    assert.equal(db.getSchemaVersion(), Number.parseInt(file, 10) - 1);
    await writeFile(join(prior, file), source);
    db.migrate(prior);
  }
  db.run("INSERT INTO academic_grade_import_disciplines VALUES ('c2','i','d',3,'Тема 2','C1',?,'Тема 2')", now);
  db.run(`INSERT INTO academic_grade_records VALUES ('r2',?,'i','m','d','З','good',4,'manual','accepted',
    NULL,'Лист','C2',2,3,'{"cell":"C2"}',?,'4')`, ws, now);
  db.run("INSERT INTO document_ocr_corrections VALUES (?,?,1,?,1,1,'п0ле','п0ле','поле','operator',?)",
    ws, versionId, 'a'.repeat(64), now);
  db.migrate(migrations);
  db.migrate(migrations);
  function verify() {
    assert.equal(db.getSchemaVersion(), CURRENT_SCHEMA_VERSION);
    assert.equal(db.quickCheck(), true);
    assert.deepEqual(db.foreignKeyCheck(), []);
    const current = snapshot();
    for (const [i, old] of original.entries()) {
      for (const key of Object.keys(old)) assert.deepEqual(current[i][key], old[key], key);
    }
    assert.equal(current[1].subject_key, '');
    assert.equal(current[2].topic_name, null);
    assert.equal(current[3].corrected_value, null);
    assert.equal(db.get("SELECT corrected_value FROM academic_grade_records WHERE id='r2'").corrected_value, '4');
    assert.equal(db.get('SELECT corrected_text FROM document_ocr_corrections').corrected_text, 'поле');
  }
  verify();
  db.close();
  db = null;
  const { archivePath } = await createBackup({ databasePath: path, dataDir: root, backupDir: join(root, 'backups'), includeApplication: false });
  assert.equal((await verifyBackup({ archivePath })).status, 'ok');
  const restored = join(root, 'restored.sqlite3');
  await restoreDatabaseFile({ archivePath, targetDatabasePath: restored, apply: true });
  db = new Database(restored, { readonly: true });
  verify();
});

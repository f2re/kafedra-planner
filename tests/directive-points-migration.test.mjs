import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { persistDirective } from '../packages/work-management/src/service.mjs';
import { directivePoints, updatePoint } from '../packages/directive-archive/src/points.mjs';
import { createBackup, verifyBackup, restoreDatabaseFile } from '../packages/backup/src/service.mjs';
import { CURRENT_SCHEMA_VERSION } from './helpers/current-schema.mjs';

test('033 → 034 сохраняет поручения, сбой откатывается, отметка и история восстанавливаются', async t => {
  const root = await mkdtemp(join(tmpdir(), 'points-upgrade-'));
  const path = join(root, 'source.sqlite3');
  const baseline = join(root, 'prior');
  const migrationsDir = resolve('migrations');
  const migration = '034_directive_points.sql';
  await mkdir(baseline);
  for (const file of await readdir(migrationsDir)) {
    if (Number.parseInt(file, 10) <= 33) await copyFile(join(migrationsDir, file), join(baseline, file));
  }
  let db = new Database(path, { migrationsDir: baseline });
  t.after(async () => { db?.close(); await rm(root, { recursive: true, force: true }); });
  const ws = ensureDefaultWorkspace(db).id;
  const { versionId } = registerDocument(db, { workspaceId: ws, title: 'Приказ', originalName: '1.txt',
    detectedFormat: 'text', mediaType: 'text/plain', blob: { sha256: '1'.repeat(64), sizeBytes: 5, storagePath: join(root, '1.txt') } });
  const card = persistDirective(db, { workspaceId: ws, documentVersionId: versionId, documentTitle: 'Приказ',
    result: { kind: 'order', issuedAt: '2026-09-08', documentNumber: '1',
      assignments: [{ itemNo: '1', title: 'Проверка', instructionText: 'Провести проверку', dueDate: '2026-09-14',
        evidence: { locator: { startLine: 7 } } }] } });
  const original = () => [db.get('SELECT * FROM document_versions'), db.get('SELECT id, directive_id, status, due_date, evidence_json FROM assignments'),
    db.all('SELECT * FROM calendar_items ORDER BY id')];
  const before = original();
  await writeFile(join(baseline, migration), await readFile(join(migrationsDir, migration), 'utf8') + '\nSELECT * FROM forced_point_failure;');
  assert.throws(() => db.migrate(baseline), /forced_point_failure/u);
  assert.equal(db.getSchemaVersion(), 33);
  assert.ok(!db.all('PRAGMA table_info(assignments)').some(c => c.name === 'directive_relevance'));
  assert.deepEqual(original(), before);
  db.migrate(migrationsDir);
  const [entry] = directivePoints(db, ws, card.id);
  assert.equal(entry.directive_relevance, null);
  updatePoint(db, ws, { enabled: false }, card.id, entry.id, { revision: entry.revision, relevance: 'unimportant' });
  db.migrate(migrationsDir);
  function verify() {
    assert.equal(db.getSchemaVersion(), CURRENT_SCHEMA_VERSION);
    assert.equal(db.quickCheck(), true);
    assert.deepEqual(db.foreignKeyCheck(), []);
    assert.deepEqual(original(), before);
    assert.equal(db.get('SELECT directive_relevance FROM assignments').directive_relevance, 'unimportant');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='directive.point_changed'").n, 1);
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

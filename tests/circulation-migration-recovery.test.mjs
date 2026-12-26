import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { applyCirculation, circulationContext, digest } from '../packages/directive-archive/src/circulation.mjs';
import { createBackup, verifyBackup, restoreBackup } from '../packages/backup/src/service.mjs';

const migrations = resolve('migrations');
const migration = '039_circulation.sql';
const tables = ['sheets', 'rows', 'samples', 'receipts', 'scans', 'templates', 'exports'].map(s => 'circulation_' + s);
const snapshot = (db, names) => names.map(name => db.all(`SELECT * FROM ${name} ORDER BY rowid`));

function check(db, version) {
  assert.equal(db.getSchemaVersion(), version);
  assert.equal(db.quickCheck(), true);
  assert.deepEqual(db.foreignKeyCheck(), []);
}

test('Листы доведения 038 → 039: чистая установка, откат, повтор, резервная копия и восстановление с подтверждениями', async t => {
  const root = await mkdtemp(join(tmpdir(), 'circulation-recovery-'));
  const prior = join(root, 'migrations');
  const dataDir = join(root, 'data');
  const databasePath = join(dataDir, 'kafedra-planner.sqlite3');
  const blobDir = join(dataDir, 'blobs');
  let db;
  t.after(async () => { db?.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(blobDir, { recursive: true });
  await mkdir(prior);
  for (const file of await readdir(migrations)) {
    if (Number.parseInt(file, 10) <= 38) await copyFile(join(migrations, file), join(prior, file));
  }

  db = new Database(databasePath, { migrationsDir: prior });
  const ws = ensureDefaultWorkspace(db).id;
  const person = createPerson(db, ws, { displayName: 'Автор листа' });
  const colleague = createPerson(db, ws, { displayName: 'Второй сотрудник' });
  const account = createAuthAccount(db, ws, {
    personId: person.id, username: 'sheet-owner', role: 'admin', password: 'Local-fixture-391!'
  });
  const bytes = Buffer.from('Распоряжение № 391. Довести до всех сотрудников кафедры.');
  const sha256 = digest(bytes);
  const storagePath = join(blobDir, sha256);
  await writeFile(storagePath, bytes);
  const { versionId } = registerDocument(db, {
    workspaceId: ws, title: 'Распоряжение', originalName: 'directive.txt', detectedFormat: 'text',
    mediaType: 'text/plain', requestedType: 'directive', blob: { sha256, storagePath, sizeBytes: bytes.length }
  });
  db.run(`INSERT INTO directives(id,workspace_id,source_document_version_id,directive_kind,
    title,evidence_json,created_at,updated_at) VALUES ('directive',?,?,'Распоряжение','О порядке работы','{}',?,?)`,
  ws, versionId, '2026-12-15', '2026-12-15');
  const sources = ['workspaces', 'people', 'auth_accounts', 'directives', 'documents', 'document_versions'];
  const before = snapshot(db, sources);
  const schema = () => db.all('SELECT name,sql FROM sqlite_master ORDER BY name');
  const original = schema();
  const sql = await readFile(join(migrations, migration), 'utf8');
  await writeFile(join(prior, migration), sql + '\nSELECT * FROM forced_circulation_failure;');
  assert.throws(() => db.migrate(prior), /forced_circulation_failure/u);
  check(db, 38);
  assert.deepEqual(schema(), original);
  assert.deepEqual(snapshot(db, sources), before);

  await writeFile(join(prior, migration), sql);
  db.migrate(prior);
  check(db, 39);
  const clean = new Database(join(root, 'clean.sqlite3'), { migrationsDir: prior });
  try {
    check(clean, 39);
    assert.deepEqual(clean.all('SELECT name,sql FROM sqlite_master ORDER BY name'), schema());
    assert.deepEqual(snapshot(clean, tables), tables.map(() => []));
  } finally { clean.close(); }

  const auth = { authenticated: true, enabled: true, role: 'admin', personId: person.id, accountId: account.id };
  const context = () => circulationContext(db, ws, auth, 'directive', { authMode: 'accounts' });
  function apply(action, body) {
    const ctx = context();
    db.transaction(() => applyCirculation(db, ctx, action, {
      revision: ctx.result.revision, sheetId: ctx.current?.id, ...body
    }));
  }
  apply('save', { ids: [person.id, colleague.id], content: 'Ознакомиться с порядком работы' });
  const sample = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  apply('sign', { sample });
  apply('paper', { ids: [colleague.id], scan: sample });
  const sheet = context().result.sheet;
  assert.equal(sheet.done, 2);
  assert.equal(sheet.scans.length, 1);
  const saved = snapshot(db, tables);
  const verify = () => {
    check(db, 39);
    assert.deepEqual(snapshot(db, sources), before);
    assert.deepEqual(snapshot(db, tables), saved);
    assert.deepEqual(context().result.sheet, sheet);
  };
  db.migrate(prior);
  verify();
  db.close();
  db = null;

  const { archivePath } = await createBackup({
    databasePath, dataDir, backupDir: join(root, 'backups'), includeApplication: false
  });
  assert.equal((await verifyBackup({ archivePath })).status, 'ok');
  // Take the entire installation offline before restoring to its original path.
  // A surviving source blob must not make this check pass.
  await rename(dataDir, join(root, 'offline'));
  await restoreBackup({ archivePath, targetDataDir: dataDir, apply: true });
  db = new Database(databasePath, { readonly: true });
  verify();
  const restoredPath = db.get('SELECT storage_path FROM file_blobs WHERE sha256=?', sha256).storage_path;
  assert.equal(restoredPath, storagePath);
  assert.deepEqual(await readFile(restoredPath), bytes);
});

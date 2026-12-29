import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createCalendarItem } from '../packages/calendar/src/service.mjs';
import { createPersonalWork } from '../packages/work-management/src/personal-work.mjs';
import { createBackup, verifyBackup, restoreBackup } from '../packages/backup/src/service.mjs';

const migration = '040_personal_work.sql';

test('039 → 040 сохраняет людей и общий календарь при сбое, повторе и восстановлении', async t => {
  const root = await mkdtemp(join(tmpdir(), 'personal-work-'));
  const staged = join(root, 'migrations');
  const dataDir = join(root, 'data');
  const path = join(dataDir, 'kafedra-planner.sqlite3');
  await mkdir(staged);
  await mkdir(join(dataDir, 'blobs'), { recursive: true });
  let db;
  t.after(async () => { db?.close(); await rm(root, { recursive: true, force: true }); });
  for (const file of await readdir(resolve('migrations'))) {
    if (Number.parseInt(file, 10) <= 39) await copyFile(resolve('migrations', file), join(staged, file));
  }
  const check = (database, version) => {
    assert.equal(database.getSchemaVersion(), version);
    assert.equal(database.quickCheck(), true);
    assert.deepEqual(database.foreignKeyCheck(), []);
  };
  const schema = database => database.all('SELECT name, sql FROM sqlite_master ORDER BY name');
  const rows = tables => tables.map(table => db.all(`SELECT * FROM ${table} ORDER BY rowid`));
  db = new Database(path, { migrationsDir: staged });
  const workspaceId = ensureDefaultWorkspace(db).id;
  const person = createPerson(db, workspaceId, { displayName: 'Ответственный' });
  const auth = { authenticated: true, personId: person.id, workspaceId };
  const shared = createCalendarItem(db, workspaceId, { title: 'Общее заседание', startsAt: '2027-01-20' });
  const before = rows(['people', 'calendar_items']);
  const baseSchema = schema(db);
  const sql = await readFile(resolve('migrations', migration), 'utf8');
  await writeFile(join(staged, migration), sql + '\nSELECT * FROM forced_failure_040;');
  assert.throws(() => db.migrate(staged), /forced_failure_040/u);
  check(db, 39);
  assert.deepEqual(schema(db), baseSchema);
  assert.deepEqual(rows(['people', 'calendar_items']), before);

  await writeFile(join(staged, migration), sql);
  db.migrate(staged);
  check(db, 40);
  assert.deepEqual(rows(['people', 'calendar_items']), before);
  const clean = new Database(join(root, 'clean.db'), { migrationsDir: staged });
  try {
    check(clean, 40);
    assert.deepEqual(schema(clean), schema(db));
  } finally { clean.close(); }
  assert.equal(db.get('SELECT count(*) AS n FROM personal_work_creations WHERE calendar_item_id = ?', shared.id).n, 0);
  db.run("INSERT INTO person_specializations VALUES (?, 'science', ?)", person.id, person.created_at);
  assert.throws(() => db.run("INSERT INTO person_specializations VALUES (?, 'science', ?)", person.id, person.created_at), /UNIQUE/);
  const task = { kind: 'task', title: 'Задача', requestId: 'create-task', date: '2027-01-14' };
  const { id } = createPersonalWork(db, auth, task);
  createPersonalWork(db, auth, { kind: 'event', title: 'Обсуждение', requestId: 'create-event', date: '2027-01-12' });
  const tables = ['people', 'calendar_items', 'person_specializations', 'personal_work_creations',
    'assignments', 'assignment_executors', 'audit_log'];
  const saved = rows(tables);
  db.migrate(staged);
  check(db, 40);
  assert.deepEqual(rows(tables), saved);
  db.close();
  db = null;
  const { archivePath } = await createBackup({
    databasePath: path, dataDir, backupDir: join(root, 'backups'), includeApplication: false
  });
  assert.equal((await verifyBackup({ archivePath })).status, 'ok');
  await rename(dataDir, join(root, 'offline'));
  await restoreBackup({ archivePath, targetDataDir: dataDir, apply: true });
  db = new Database(path);
  check(db, 40);
  assert.equal(createPersonalWork(db, auth, task).id, id);
  assert.deepEqual(rows(tables), saved);
});

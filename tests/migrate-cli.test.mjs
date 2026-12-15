import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { CURRENT_SCHEMA_VERSION } from './helpers/current-schema.mjs';

function fixture(t, version = 1) {
  const root = mkdtempSync(join(tmpdir(), 'kafedra-migrate-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const migrations = join(root, 'migrations');
  const path = join(root, 'data', 'kafedra-planner.sqlite3');
  mkdirSync(migrations);
  for (const name of readdirSync('migrations')) {
    if (Number.parseInt(name, 10) <= version) copyFileSync(join('migrations', name), join(migrations, name));
  }
  function migrate({ app = root, skipBackup = false, error } = {}) {
    const result = spawnSync(process.execPath, ['scripts/migrate.mjs'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TMPDIR: root,
        KAFEDRA_APPLICATION_DIR: app,
        KAFEDRA_DATA_DIR: join(root, 'data'),
        KAFEDRA_BACKUP_INCLUDE_APPLICATION: 'false',
        KAFEDRA_SKIP_AUTO_BACKUP: String(skipBackup)
      }
    });
    assert.ifError(result.error);
    if (error) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
      assert.equal(result.stdout, '');
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function inspect(callback) {
    const db = new Database(path);
    try { return callback(db); } finally { db.close(); }
  }
  return { migrate, inspect, migrations, path };
}

test('migration CLI upgrades the published schema, reports the exact steps and repeats without a second backup', t => {
  const { migrate, inspect, path } = fixture(t, 31);
  const initial = migrate();
  assert.equal(initial.previousSchemaVersion, 0);
  assert.equal(initial.schemaVersion, 31);
  assert.equal(initial.backup, null);
  inspect(db => db.run("UPDATE workspaces SET name = 'Кафедра метеорологии'"));
  const upgraded = migrate({ app: resolve('.') });
  assert.equal(upgraded.previousSchemaVersion, 31);
  assert.equal(upgraded.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(upgraded.appliedMigrations, Array.from({ length: CURRENT_SCHEMA_VERSION - 31 }, (_, i) => i + 32));
  assert.ok(existsSync(upgraded.backup));
  assert.equal(upgraded.workspaceId, initial.workspaceId);
  assert.equal(upgraded.databasePath, path);
  const repeated = migrate({ app: resolve('.') });
  assert.deepEqual(repeated, { ...upgraded, previousSchemaVersion: CURRENT_SCHEMA_VERSION, appliedMigrations: [], backup: null });
  migrate({ error: /Понижение версии/ });
  inspect(db => {
    assert.equal(db.getSchemaVersion(), CURRENT_SCHEMA_VERSION);
    assert.equal(db.get('SELECT name FROM workspaces').name, 'Кафедра метеорологии');
  });
});

test('migration CLI rejects gaps, duplicate files and altered migration history before applying SQL', t => {
  const { migrate, inspect, migrations } = fixture(t, 2);
  migrate();
  const extra = join(migrations, '004_skip.sql');
  writeFileSync(extra, 'SELECT 1;');
  migrate({ error: /набор миграций/ });
  rmSync(extra);
  writeFileSync(join(migrations, '002_duplicate.sql'), 'SELECT 1;');
  migrate({ error: /набор миграций/ });
  inspect(db => db.run("UPDATE schema_migrations SET name = '001_other.sql' WHERE version = 1"));
  migrate({ app: resolve('.'), error: /schema_migrations/ });
  inspect(db => db.run('DELETE FROM schema_migrations WHERE version = 1'));
  migrate({ app: resolve('.'), error: /schema_migrations/ });
  assert.deepEqual(inspect(db => db.all('SELECT version FROM schema_migrations').map(row => row.version)), [2]);
});

for (const [failure, sql] of [
  ['schema_migrations', 'DELETE FROM schema_migrations WHERE version = 1;'],
  ['quick_check', `CREATE TABLE checked(n INTEGER CHECK(n > 0));
    PRAGMA ignore_check_constraints = ON;
    INSERT INTO checked VALUES (0);
    PRAGMA ignore_check_constraints = OFF;`],
  ['foreign_key_check', `CREATE TABLE linked(id TEXT REFERENCES workspaces(id) DEFERRABLE INITIALLY DEFERRED);
    INSERT INTO linked VALUES ('missing');`]
]) {
  test(`migration CLI rolls back all pending steps when ${failure} fails`, t => {
    const { migrate, inspect, migrations, path } = fixture(t);
    migrate();
    const original = inspect(db => db.get('SELECT * FROM workspaces'));
    writeFileSync(join(migrations, '002_change.sql'), "UPDATE workspaces SET name = 'Изменено';");
    writeFileSync(join(migrations, '003_invalid.sql'), sql);
    // Exercise both the installer's external backup mode and the CLI restore path.
    const skipBackup = failure !== 'foreign_key_check';
    migrate({ skipBackup, error: new RegExp(failure) });
    inspect(db => {
      assert.equal(db.getSchemaVersion(), 1);
      assert.deepEqual(db.get('SELECT * FROM workspaces'), original);
      assert.ok(db.quickCheck());
      assert.deepEqual(db.foreignKeyCheck(), []);
    });
    assert.equal(readdirSync(dirname(path)).some(name => name.includes('.before-restore-')), !skipBackup);
  });
}

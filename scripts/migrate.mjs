import { existsSync, readdirSync } from 'node:fs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createBackup, restoreDatabaseFile } from '../packages/backup/src/service.mjs';

const config = loadConfig();
const migrations = readdirSync(config.migrationsDir).filter(name => name.endsWith('.sql')).sort();
if (!migrations.length || migrations.some((name, index) =>
  !/^\d{3}_[a-z0-9_]+\.sql$/u.test(name) || Number(name.slice(0, 3)) !== index + 1)) {
  throw new Error('Неполный или некорректный набор миграций. Проверьте установочный пакет.');
}

// MAX(version) alone cannot detect a missing intermediate migration or a
// different migration with the same number. Require an exact release prefix.
function installedVersion(database) {
  const tracked = database.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'");
  const rows = tracked ? database.all('SELECT version, name FROM schema_migrations ORDER BY version') : [];
  const version = rows.at(-1)?.version ?? 0;
  if (version > migrations.length) {
    throw new Error(`Версия базы ${version} новее версии ${migrations.length} в пакете. Понижение версии запрещено.`);
  }
  if (rows.some((row, index) => row.version !== index + 1 || row.name !== migrations[index])
    || (!rows.length && database.get(`SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name <> 'schema_migrations' AND name NOT GLOB 'sqlite_*'`))) {
    throw new Error('История schema_migrations не соответствует установочному пакету. Проверьте базу и версию пакета.');
  }
  return version;
}

let previousSchemaVersion = 0;
if (existsSync(config.databasePath)) {
  const installed = new Database(config.databasePath, { readonly: true });
  try {
    previousSchemaVersion = installedVersion(installed);
  } finally {
    installed.close();
  }
}

const skipAutomaticBackup = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.KAFEDRA_SKIP_AUTO_BACKUP || '').toLowerCase()
);
let backup = null;
if (
  config.autoBackupBeforeMigration
  && !skipAutomaticBackup
  && previousSchemaVersion > 0 && previousSchemaVersion < migrations.length
) {
  backup = await createBackup({
    databasePath: config.databasePath,
    dataDir: config.dataDir,
    blobDir: config.blobDir,
    configPath: config.backupConfigPath || null,
    applicationDir: config.applicationDir,
    versionPath: `${config.applicationDir}/VERSION`,
    backupDir: config.backupDir,
    keyFile: config.backupEncryptionKeyFile || null,
    includeApplication: config.backupIncludeApplication,
    keep: config.backupKeep,
    reason: 'pre-migration'
  });
}

let database;
let migrationStarted = false;
try {
  database = new Database(config.databasePath);
  // Only the explicit CLI upgrade runs full checks. Keep all pending steps and
  // validation atomic even when the installer owns the pre-update backup.
  const { workspace, schemaVersion } = database.transaction(() => {
    if (installedVersion(database) !== previousSchemaVersion) {
      throw new Error('Версия базы изменилась во время подготовки. Повторите обновление.');
    }
    migrationStarted = true;
    database.migrate(config.migrationsDir);
    const workspace = ensureDefaultWorkspace(database);
    const schemaVersion = installedVersion(database);
    if (schemaVersion !== migrations.length) throw new Error('Применены не все миграции установочного пакета.');
    if (!database.quickCheck()) throw new Error('Проверка целостности SQLite (quick_check) не пройдена.');
    if (database.foreignKeyCheck().length) throw new Error('В базе нарушены связи (foreign_key_check).');
    return { workspace, schemaVersion };
  });
  console.log(JSON.stringify({
    status: 'ok',
    databasePath: config.databasePath,
    workspaceId: workspace.id,
    previousSchemaVersion,
    schemaVersion,
    appliedMigrations: migrations.slice(previousSchemaVersion).map(name => Number(name.slice(0, 3))),
    backup: backup?.archivePath || null
  }));
} catch (error) {
  if (database) {
    database.close();
    database = null;
  }
  if (migrationStarted && backup?.archivePath) {
    await restoreDatabaseFile({
      archivePath: backup.archivePath,
      keyFile: config.backupEncryptionKeyFile || null,
      targetDatabasePath: config.databasePath,
      apply: true,
      force: true
    });
  }
  throw error;
} finally {
  database?.close();
}

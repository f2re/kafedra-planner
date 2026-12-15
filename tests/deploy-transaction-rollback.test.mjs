import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Database } from '../packages/storage/src/database.mjs';
import { createBackup } from '../packages/backup/src/service.mjs';

const run = promisify(execFile);
const installer = await readFile(resolve('deploy/install.sh'), 'utf8');
const functions = installer.slice(installer.indexOf('log_event() {'), installer.indexOf('move_current_aside() {'));

test('rollback restores encrypted data and only local assistant settings, including old journals', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-transaction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tx = join(root, 'active');
  const dataDir = join(root, 'data');
  const previous = join(root, 'previous');
  const backupDir = join(root, 'backups');
  const configPath = join(root, 'planner.env');
  const databasePath = join(dataDir, 'kafedra-planner.sqlite3');
  const keyFile = join(root, 'secret $(touch unexpected)');
  const config = `KAFEDRA_HOST=127.0.0.1\nKAFEDRA_BACKUP_KEY_FILE="${keyFile}"\n`;
  for (const dir of [tx, dataDir, join(previous, 'scripts'), join(previous, 'runtime/node/bin')]) {
    await mkdir(dir, { recursive: true });
  }
  // Only the previous release has an executable runtime in this fixture.
  await symlink(process.execPath, join(previous, 'runtime/node/bin/node'));
  await symlink(resolve('scripts/backup-restore.mjs'), join(previous, 'scripts/backup-restore.mjs'));
  await writeFile(join(tx, 'previous-current-target'), previous);
  await writeFile(join(tx, 'config.before'), config);
  await writeFile(join(tx, 'config.existed'), '');
  await writeFile(configPath, config);
  await writeFile(keyFile, randomBytes(48));
  new Database(databasePath, { migrationsDir: resolve('migrations') }).close();
  const { archivePath } = await createBackup({ databasePath, dataDir, backupDir, keyFile, configPath });
  await writeFile(join(tx, 'backup-path'), archivePath);
  const invoke = (command) => run('bash', ['-euc', `${functions}
    # The test has no root privileges or system account. Only skip ownership changes.
    install() { :; }
    chown() { :; }
    ${command}`], {
    cwd: root, env: {
      PATH: process.env.PATH, TMPDIR: root, TX_ROOT: root, TX_DIR: tx, DATA_DIR: dataDir, BACKUP_DIR: backupDir,
      APP_SOURCE: resolve('.'), GLOBAL_LOG: join(root, 'log'), CONFIG_FILE: configPath, CONFIG_DIR: root,
      KAFEDRA_BACKUP_KEY_FILE: '/invalid/inherited-key'
    }
  });

  const plugin = `assistant-plugins-${'af'.repeat(32)}.json`;
  const names = ['llm-settings.json', 'assistant-prompts.json', plugin];
  await symlink(keyFile, join(dataDir, plugin));
  await assert.rejects(invoke('snapshot_assistant_settings'), /Небезопасный файл/u);
  await rm(join(dataDir, plugin));
  for (const name of [...names, 'assistant-plugins-abc.json', `${plugin}.tmp`, 'other.json']) {
    await writeFile(join(dataDir, name), JSON.stringify({ name }));
  }
  await invoke('snapshot_assistant_settings');
  const snapshot = join(tx, 'assistant.before');
  assert.deepEqual((await readdir(snapshot)).sort(), [...names].sort());
  await rm(join(dataDir, plugin));
  await writeFile(join(dataDir, names[0]), 'changed');
  await writeFile(configPath, 'KAFEDRA_BACKUP_KEY_FILE=wrong\n');
  for (const oldJournal of [false, true]) {
    if (oldJournal) await rm(snapshot, { recursive: true });
    await invoke('restore_backup_if_available');
    assert.equal(await readFile(configPath, 'utf8'), config);
    for (const name of names) {
      assert.equal(await readFile(join(dataDir, name), 'utf8'), JSON.stringify({ name }));
      assert.equal((await stat(join(dataDir, name))).mode & 0o777, 0o600);
    }
  }
  assert.equal((await readdir(root)).includes('unexpected'), false);
  assert.equal((await readFile(join(root, 'log'), 'utf8')).includes(keyFile), false);
});

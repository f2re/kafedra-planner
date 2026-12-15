import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../../core/src/errors.mjs';
import { pluginDefinition } from './assistant-plugins.mjs';

const SETTING = 'settings.assistant.plugins';
const ID = /^[0-9a-f]{32}$/u;

// An explicit personal setting, like the calendar start mode. Never record
// prompts, examples, replies or learned selections alongside the definitions.
export function pluginLibrary(database, { workspaceId, accountId, dataDir }) {
  if (accountId) {
    return {
      read() {
        const row = database.get(`SELECT choice_value FROM ui_choice_preferences
          WHERE workspace_id = ? AND account_id = ? AND context_key = ? AND interaction_id = 'explicit'`,
        workspaceId, accountId, SETTING);
        return row ? JSON.parse(row.choice_value) : [];
      },
      write(plugins) {
        database.run(`INSERT INTO ui_choice_preferences
          (workspace_id, account_id, context_key, interaction_id, choice_value, selected_at)
          VALUES (?, ?, ?, 'explicit', ?, ?)
          ON CONFLICT(workspace_id, account_id, context_key, interaction_id) DO UPDATE SET
          choice_value = excluded.choice_value, selected_at = excluded.selected_at`,
        workspaceId, accountId, SETTING, JSON.stringify(plugins), new Date().toISOString());
      }
    };
  }

  // An installation explicitly running without authentication has no account FK.
  // Keep its workspace library alongside the existing local assistant settings.
  const key = createHash('sha256').update(workspaceId).digest('hex');
  const path = join(dataDir, `assistant-plugins-${key}.json`);
  return {
    read() {
      try { return JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    write(plugins) {
      const temporary = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(plugins), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, path);
    }
  };
}

export function changePlugin(database, library, body, remove) {
  const { id, revision } = body ?? {};
  if (typeof id !== 'string' || !ID.test(id) || !Number.isSafeInteger(revision) || revision < 0) {
    throw new AppError('plugin_invalid_revision', 'Выберите плагин заново.');
  }
  return database.transaction(() => {
    const plugins = library.read();
    const existing = plugins.find(plugin => plugin.id === id);
    const rest = plugins.filter(plugin => plugin.id !== id);
    const draft = remove ? null : pluginDefinition(body);
    if (existing && draft?.title === existing.title && draft.instruction === existing.instruction && draft.code === existing.code) return plugins;
    if ((existing?.revision ?? 0) !== revision || (remove && !existing)) {
      throw new AppError('plugin_conflict', 'Плагин уже изменён. Обновите список или сохраните копию.', 409);
    }
    if (!remove && rest.length >= 100) throw new AppError('plugin_limit', 'В библиотеке уже 100 плагинов.', 409);
    if (draft) rest.unshift({ id, revision: revision + 1, ...draft });
    library.write(rest);
    return rest;
  });
}

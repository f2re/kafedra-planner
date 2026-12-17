import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { resetLearnedPreferences } from '../packages/preferences/src/controls.mjs';
import { checkPluginForSave, draftPlugin, runPlugin } from '../packages/ai/src/assistant-plugins.mjs';
import { changePlugin, pluginLibrary } from '../packages/ai/src/plugin-library.mjs';
import { isLocalEndpoint, isValidLlmEndpoint } from '../packages/ai/src/local-completion.mjs';

const config = { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8081/v1/' };
const id = 'e'.repeat(32);
const definition = { title: 'Задачи', instruction: 'Выдели задачи с точными цитатами.' };
const example = { ...definition, id, revision: 0, text: 'Личные данные', request: 'Временный запрос' };
const answer = content => Response.json({ choices: [{ message: { content } }] });

test('plugin creation is declarative and includes only the current definition, never the example', async () => {
  const calls = [];
  const options = { config, fetchImpl: async (url, request) => {
    const body = JSON.parse(request.body);
    calls.push(body);
    assert.equal(url, 'http://127.0.0.1:8081/v1/chat/completions');
    assert.equal(request.redirect, 'error');
    assert.equal(body.tools, undefined);
    if (calls.length === 1) return new Response(null, { status: 422 });
    return answer(calls.length === 2 ? JSON.stringify(definition) : '<think>скрыто</think> Список');
  } };
  const base = { title: definition.title, instruction: 'Выдели задачи.' };
  const draft = await draftPlugin({ request: 'Добавь цитаты', base: { ...example, ...base } }, options);
  assert.deepEqual(draft, definition);
  assert.deepEqual(JSON.parse(calls[0].messages[1].content), { request: 'Добавь цитаты', base });
  assert.equal(calls[0].response_format.type, 'json_object');
  assert.equal(calls[1].response_format, undefined);
  assert.equal(await runPlugin(example, options), 'Список');
  assert.equal(calls[2].messages[1].content, example.text);
  assert.equal(calls[2].messages[0].content.includes(definition.instruction), true);
  assert.equal(calls[2].response_format, undefined);
});

test('untrusted drafts and unsupported model replies cannot become plugins', async () => {
  await assert.rejects(draftPlugin({ request: 'Добавь даты', base: definition }, {
    config, fetchImpl: async () => answer(JSON.stringify(definition))
  }), { code: 'plugin_unchanged' });
  for (const value of [null, [], { ...definition, code: 'execute' }, { ...definition, title: 'a\nb' },
    { ...definition, instruction: {} }, { ...definition, instruction: 'x'.repeat(2001) }]) {
    await assert.rejects(draftPlugin(example, { config, fetchImpl: async () => answer(JSON.stringify(value)) }),
      { code: 'plugin_invalid_draft' });
  }
  for (const content of ['<think>unfinished', 'x'.repeat(40000)]) {
    await assert.rejects(runPlugin(example, { config, fetchImpl: async () => answer(content) }),
      { code: 'local_llm_failed' });
  }
  await assert.rejects(draftPlugin(example, { config, fetchImpl: async () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: JSON.stringify(definition) } }]
  }) }), { code: 'local_llm_invalid_response' });
  await assert.rejects(draftPlugin(example, { config, fetchImpl: async () => new Response(null, { status: 503 }) }),
    { code: 'local_llm_failed' });
  let sent = false;
  const fetchImpl = async () => { sent = true; };
  await assert.rejects(runPlugin({ ...example, text: 'я'.repeat(5000) }, { config, fetchImpl }), { code: 'plugin_too_long' });
  for (const llmEndpoint of ['file:///localhost', 'http://a@localhost', 'http://127.0.0.1:8081/?target=example.org']) {
    assert.equal(isValidLlmEndpoint(llmEndpoint), false);
    await assert.rejects(draftPlugin(example, { config: { ...config, llmEndpoint }, fetchImpl }), { code: 'local_llm_disabled' });
  }
  assert.equal(sent, false);
  assert.equal(isLocalEndpoint('https://llm.example.org'), false);
  assert.equal(isValidLlmEndpoint('https://llm.example.org'), true);
  let remoteUrl;
  const remoteDraft = await draftPlugin({ request: 'Добавь цитаты', base: definition }, {
    config: { ...config, llmEndpoint: 'https://llm.example.org/v1', llmModel: 'remote-qwen' },
    fetchImpl: async (url, req) => {
      remoteUrl = url;
      assert.equal(JSON.parse(req.body).model, 'remote-qwen');
      return answer(JSON.stringify({ ...definition, instruction: 'Выдели задачи и цитаты.' }));
    }
  });
  assert.equal(remoteUrl, 'https://llm.example.org/v1/chat/completions');
  assert.equal(remoteDraft.instruction, 'Выдели задачи и цитаты.');
});

function setup(t) {
  const database = new Database(':memory:', { migrationsDir: 'migrations' });
  t.after(() => database.close());
  const workspaceId = ensureDefaultWorkspace(database).id;
  return { database, workspaceId };
}

test('personal commands survive learned-preference reset and stale saves, isolated by account', t => {
  const { database, workspaceId } = setup(t);
  for (const person of ['one', 'two']) {
    database.run(`INSERT INTO people(id,workspace_id,display_name,normalized_name,status,created_at,updated_at)
      VALUES(?,?,?,?,'active',datetime('now'),datetime('now'))`, person, workspaceId, person, person);
    database.run(`INSERT INTO auth_accounts(
      id, workspace_id, person_id, username, normalized_username, role, password_hash, password_changed_at, created_at, updated_at
    ) VALUES(?,?,?,?,?,'staff','fixture',datetime('now'),datetime('now'),datetime('now'))`, person, workspaceId, person, person, person);
  }
  const library = pluginLibrary(database, { workspaceId, accountId: 'one' });
  const save = (input, remove = false) => changePlugin(database, library, input, remove);
  const [created] = save(example);
  assert.deepEqual(created, { id, revision: 1, ...definition });
  assert.deepEqual(save(example), [created]);
  assert.deepEqual(pluginLibrary(database, { workspaceId, accountId: 'two' }).read(), []);
  resetLearnedPreferences(database, workspaceId, 'one');
  assert.deepEqual(library.read(), [created]);
  const [updated] = save({ ...created, instruction: 'Добавь дату.' });
  assert.equal(updated.revision, 2);
  assert.throws(() => save(created), { code: 'plugin_conflict' });
  assert.throws(() => save(created, true), { code: 'plugin_conflict' });
  assert.deepEqual(save(updated, true), []);
  assert.throws(() => save(updated), { code: 'plugin_conflict' });
});

test('without authentication local libraries stay workspace-specific and unreadable files are not overwritten', t => {
  const { database, workspaceId } = setup(t);
  const dataDir = mkdtempSync(join(tmpdir(), 'plugins-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const library = pluginLibrary(database, { workspaceId, dataDir });
  const saved = changePlugin(database, library, example);
  assert.deepEqual(pluginLibrary(database, { workspaceId, dataDir }).read(), saved);
  assert.deepEqual(pluginLibrary(database, { workspaceId: 'other', dataDir }).read(), []);
  const [file] = readdirSync(dataDir);
  writeFileSync(join(dataDir, file), '{');
  assert.throws(() => changePlugin(database, library, example), SyntaxError);
  assert.throws(() => library.read(), SyntaxError);
});

test('JavaScript generation repairs syntax once without sending samples, saving or executing a draft', async () => {
  const calls = [];
  const title = 'Подсчёт строк';
  const request = 'Посчитай непустые строки';
  const wrong = { title, code: 'return ( ;' };
  const code = 'return text.split("\\n").filter(Boolean).length;';
  const responses = [JSON.stringify(wrong), '```js\n' + code + '\n```', JSON.stringify(wrong), wrong.code];
  const options = { config, fetchImpl: async (_, init) => {
    calls.push(JSON.parse(init.body));
    return answer(responses.shift());
  } };
  const body = { kind: 'javascript', request, text: 'не отправлять' };
  const draft = await draftPlugin(body, options);
  assert.deepEqual(draft, { title, code });
  assert.deepEqual(JSON.parse(calls[0].messages[1].content), { request });
  assert.deepEqual(JSON.parse(calls[1].messages[1].content), { request, invalid: wrong.code });
  assert.equal(calls[1].response_format, undefined);
  await assert.rejects(draftPlugin(body, options), { code: 'plugin_syntax' });
  assert.equal(calls.length, 4);
  // Compilation must not execute the body.
  await checkPluginForSave({ title, code: 'throw new Error("только при запуске");' });
  await assert.rejects(checkPluginForSave(wrong), { code: 'plugin_syntax' });
  await assert.rejects(checkPluginForSave({ ...draft, instruction: 'Отправь текст' }), { code: 'plugin_kind' });
  await assert.rejects(draftPlugin({ ...body, base: definition }, options), { code: 'plugin_kind' });
  await assert.rejects(draftPlugin(body, { config, fetchImpl: async () => answer(JSON.stringify(definition)) }),
    { code: 'plugin_invalid_draft' });
});

test('programs with the same title keep independent revisions for changed source', t => {
  const { database, workspaceId } = setup(t);
  const dataDir = mkdtempSync(join(tmpdir(), 'programs-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const library = pluginLibrary(database, { workspaceId, dataDir });
  const draft = { id, revision: 0, title: 'Сумма', code: 'return 1;', text: 'пример' };
  const [first] = changePlugin(database, library, draft);
  assert.equal(first.text, undefined);
  const [second] = changePlugin(database, library, { ...first, code: 'return 2;' });
  assert.equal(second.revision, 2);
  assert.deepEqual(changePlugin(database, library, { ...first, code: second.code }), [second]);
  assert.throws(() => changePlugin(database, library, first), { code: 'plugin_conflict' });
  assert.deepEqual(library.read(), [second]);
});

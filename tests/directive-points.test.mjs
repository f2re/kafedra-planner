import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createPerson, persistDirective } from '../packages/work-management/src/service.mjs';
import { updateAssignmentResponsibility } from '../packages/work-management/src/responsibility.mjs';
import { saveLlmSettings } from '../packages/ai/src/llm-config-store.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, auth = false) {
  const root = await mkdtemp(join(tmpdir(), 'directive-points-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: String(auth), KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const base = await listen(t, createApp({ database: db, config, logger: { info() {}, error() {} } }));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const person = displayName => createPerson(db, ws, { displayName }).id;
  const executor = person('Иванова Анна Сергеевна');
  const controller = person('Петров Владимир Сергеевич');
  function add(number, issuedAt = '2027-01-05', sha256 = number, extract = true) {
    const version = registerDocument(db, {
      workspaceId: ws, title: number, originalName: number + '.txt', requestedType: 'directive',
      mediaType: 'text/plain', detectedFormat: 'text', blob: { sha256, sizeBytes: 50, storagePath: join(root, sha256) }
    });
    if (!extract) return version;
    return persistDirective(db, { workspaceId: ws, documentVersionId: version.versionId, documentTitle: number,
      result: { kind: 'directive', issuedAt, documentNumber: number, assignments: [
        'Подготовить ведомость по полевой практике', 'Согласовать ремонт общежития', 'Направить список публикаций'
      ].map((title, i) => ({ itemNo: String(i + 1), title, instructionText: title,
        evidence: { raw: title, locator: { startLine: i + 3 } }, coexecutorRaws: ['Николаев Н.Н.'] })) } });
  }
  async function request(path, method = 'GET', body, status = 200, headers = {}) {
    const response = await fetch(base + '/api/' + path, { method, headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const card = (id, headers) => request('directive-archive/' + id, 'GET', null, 200, headers).then(r => r.item);
  const path = (d, p) => `directive-archive/${d.id}/points/${p.id}`;
  const save = (d, p, edits, status = 200, headers) =>
    request(path(d, p), 'PATCH', { revision: p.revision, ...edits }, status, headers).then(r => r.point);
  const suggest = (d, p, status = 200, headers) =>
    request(path(d, p) + '/suggest', 'POST', null, status, headers).then(r => r.suggestion);
  return { db, ws, root, config, person, executor, controller, add, request, save, suggest, card, base };
}

test('Редактура пункта обновляет поиск и календарь, сохраняет источник и выдерживает удаление с возвратом', async t => {
  const { add, db, request, card, save } = await setup(t);
  const d = await card(add('11').id);
  const [point] = d.assignments;
  const source = () => db.get('SELECT evidence_json FROM assignments WHERE id=?', point.id).evidence_json;
  const before = source();
  const instructionText = 'Проверить анемометры в полевых условиях';
  await save(d, point, { instructionText: '  ' }, 400);
  await save(d, point, { instructionText, dueDate: '2027-01-15', controllerPersonId: 'gone' }, 400);
  const edited = await save(d, point, { instructionText, dueDate: '2027-01-15' });
  assert.equal(edited.title, instructionText);
  const calendar = async () => (await request('calendar')).items.find(i => i.source_id === point.id);
  const entry = await calendar();
  assert.equal(entry.title, instructionText);
  assert.equal(db.get(`SELECT COUNT(*) n FROM search_fts WHERE search_fts MATCH 'анемометры'`).n, 2);
  const changed = await save(d, edited, { instructionText: 'Сверить показания анемометра' });
  assert.equal((await calendar()).title, changed.title);
  assert.equal(db.get(`SELECT COUNT(*) n FROM search_fts WHERE search_fts MATCH 'анемометры'`).n, 0);
  assert.equal(source(), before);
  for (const action of ['archive', 'delete']) {
    await request(`directive-archive/${d.id}/${action}`, 'POST', {});
    assert.equal(await calendar(), undefined);
    await request(`assignments/${point.id}/progress`, 'POST', { status: 'completed' }, 409);
    await save(d, changed, { instructionText: 'Устаревшая правка' }, 409);
  }
  await request(`directive-archive/${d.id}/restore`, 'POST', {});
  assert.equal((await calendar()).id, entry.id);
  assert.equal((await card(d.id)).assignments[0].instruction_text, changed.instruction_text);
  assert.equal(source(), before);
});

test('Пункт изменяется атомарно, сохраняет источник, срок, роли и состояние выполнения', async t => {
  const { add, db, request, card, save, suggest, executor, controller } = await setup(t);
  const d = await card(add('10').id);
  const [point] = d.assignments;
  const evidence = () => db.get('SELECT evidence_json FROM assignments WHERE id=?', point.id).evidence_json;
  const original = evidence();
  await save(d, point, { dueDate: '2027-02-29' }, 400);
  await save(d, point, { dueDate: '2027-03-01', executorPersonId: 'missing' }, 400);
  await save(d, point, { relevance: 'completed' }, 400);
  await save(d, point, { status: 'completed' }, 400);
  assert.equal(db.get('SELECT due_date FROM assignments WHERE id=?', point.id).due_date, null);
  const calendar = () => db.all('SELECT id, starts_at FROM calendar_items WHERE source_id=?', point.id);
  assert.equal(calendar().length, 0);
  const edited = await save(d, point, { relevance: 'ours', executorPersonId: executor, controllerPersonId: controller, dueDate: '2027-01-09' });
  assert.equal(edited.executorPersonId, executor);
  assert.equal(edited.controllerPersonId, controller);
  assert.equal(edited.directive_relevance, 'ours');
  assert.equal(calendar()[0].starts_at, '2027-01-09');
  const calId = calendar()[0].id;
  await save(d, point, { relevance: 'unimportant' }, 409);
  const changed = await save(d, edited, { dueDate: '2027-01-12' });
  assert.deepEqual(calendar().map(c => [c.id, c.starts_at]), [[calId, '2027-01-12']]);
  assert.equal(db.get("SELECT executor_raw FROM assignment_executors WHERE assignment_id=? AND role='coexecutor'", point.id).executor_raw, 'Николаев Н.Н.');
  const open = (await request('review?status=open')).items.filter(item => item.source_id === point.id);
  assert.ok(open.every(item => item.directive_id === d.id && item.issue_code.startsWith('coexecutor_unresolved')));
  const hidden = await save(d, changed, { relevance: 'not_ours' });
  assert.equal(hidden.status, 'open');
  assert.equal((await card(d.id)).assignments[0].directive_relevance, 'not_ours');
  await suggest(d, hidden, 409);
  assert.ok(!(await request('calendar')).items.some(i => i.id === calId));
  const restored = await save(d, hidden, { relevance: null });
  assert.equal(restored.directive_relevance, null);
  assert.ok((await request('calendar')).items.some(i => i.id === calId));
  assert.equal(evidence(), original);
  const other = await card(add('11').id);
  await save(other, restored, { relevance: 'unimportant' }, 404);
});

test('Учитываются только явные решения. Старая дата не копируется, возврат отменяет сигнал', async t => {
  const { db, ws, add, card, save, suggest, executor, controller } = await setup(t);
  const old = await card(add('1', '2026-12-25').id);
  const next = await card(add('2').id);
  await save(old, old.assignments[0], { relevance: 'ours', dueDate: '2027-01-01', executorPersonId: executor });
  updateAssignmentResponsibility(db, ws, old.assignments[0].id,
    { executorPersonId: executor, controllerPersonId: controller, reason: 'Контроль поручения' });
  const skip = await save(old, old.assignments[1], { relevance: 'unimportant' });
  const audit = () => db.get('SELECT COUNT(*) AS n FROM audit_log').n;
  const before = audit();
  const hint = await suggest(next, next.assignments[0]);
  assert.equal(hint.modelStatus, 'disabled');
  assert.equal(hint.dueDate, '2027-01-12');
  assert.equal(hint.executorPersonId, executor);
  assert.equal(hint.controllerPersonId, controller);
  assert.equal(hint.relevance, 'ours');
  assert.equal((await suggest(next, next.assignments[1])).relevance, 'unimportant');
  assert.equal(audit(), before);
  assert.deepEqual((await card(next.id)).assignments, next.assignments);
  await save(old, skip, { relevance: null });
  assert.equal((await suggest(next, next.assignments[1])).relevance, null);
  assert.equal((await suggest(next, next.assignments[2])).exampleCount, 0);
});

test('Локальный сервер получает каждый пункт, частичный сбой не блокирует следующие', async t => {
  const { root, config, add, card, suggest, save } = await setup(t);
  const previous = await card(add('10').id);
  await save(previous, previous.assignments[0], { relevance: 'ours' });
  const d = await card(add('11').id);
  const calls = [];
  const endpoint = await listen(t, createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(JSON.parse(body).messages.at(-1).content);
    calls.push(input);
    const content = calls.length === 2 ? '{' : JSON.stringify({ relevance: 'not_ours' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }));
  saveLlmSettings(root, { llmEnabled: true, llmEndpoint: endpoint }, config);
  const results = [];
  for (const p of d.assignments) results.push(await suggest(d, p));
  assert.deepEqual(results.map(r => r.modelStatus), ['used', 'invalid', 'used']);
  assert.deepEqual(calls.map(c => c.text), d.assignments.map(p => p.instruction_text));
  assert.equal(calls[0].examples[0].relevance, 'ours');
  assert.equal(calls[0].examples[0].text, undefined);
  assert.deepEqual((await card(d.id)).assignments, d.assignments);
});

test('История и правки ограничены доступом, скрытые карточки не участвуют в подсказках', async t => {
  const { db, ws, base, add, person, save, suggest, card, request } = await setup(t, true);
  async function login(username) {
    const personId = person(username);
    const password = 'PointsAccessTest2026';
    createAuthAccount(db, ws, { username, personId, password, role: 'staff' });
    const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    assert.equal(res.status, 200);
    return { personId, headers: { cookie: res.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await res.json()).csrfToken } };
  }
  const a = await login('points-owner');
  const b = await login('points-editor');
  const old = add('restricted');
  const current = add('mine');
  setObjectAccess(db, ws, 'directive', old.id, { ownerPersonId: a.personId, grants: [] });
  setObjectAccess(db, ws, 'directive', current.id, { ownerPersonId: b.personId, grants: [{ personId: a.personId, role: 'reader' }] });
  const d = await card(old.id, a.headers);
  await save(d, d.assignments[0], { relevance: 'not_ours' }, 200, a.headers);
  await request('directive-archive/' + old.id, 'GET', null, 403, b.headers);
  const next = await card(current.id, b.headers);
  assert.equal((await suggest(next, next.assignments[0], 200, b.headers)).exampleCount, 0);
  assert.equal((await card(current.id, a.headers)).canEdit, false);
  await save(next, next.assignments[0], { relevance: 'unimportant' }, 403, a.headers);
  await suggest(next, next.assignments[0], 403, a.headers);
  setObjectAccess(db, ws, 'directive', current.id, { ownerPersonId: b.personId, grants: [{ personId: a.personId, role: 'editor' }] });
  await save(next, next.assignments[0], { executorPersonId: a.personId }, 403, a.headers);
  assert.equal((await suggest(next, next.assignments[0], 200, a.headers)).relevance, 'not_ours');
  await save(next, next.assignments[1], { executorPersonId: a.personId }, 200, b.headers);
  setObjectAccess(db, ws, 'directive', current.id, { ownerPersonId: b.personId, grants: [] });
  const inherited = await card(current.id, a.headers);
  assert.deepEqual(inherited.assignments.map(p => p.id), [next.assignments[1].id]);
  await save(next, next.assignments[2], { relevance: 'unimportant' }, 403, a.headers);
  await suggest(next, next.assignments[2], 403, a.headers);
});

test('Старые одинаковые копии остаются в архиве, в календаре одна дата на файл', async t => {
  const { db, ws, add, request } = await setup(t);
  const first = add('old-1');
  const second = add('old-2', '2027-01-05', 'old-1', false);
  db.run(`INSERT INTO directives(id,workspace_id,source_document_version_id,directive_kind,document_number,
    issued_at,title,status,evidence_json,created_at,updated_at)
    VALUES ('old-copy',?,?,'directive','old-1','2027-01-05','Копия','active','{}','2027-01-01','2027-01-01')`, ws, second.versionId);
  add('another');
  const items = (await request('directive-archive')).items;
  assert.equal(items.length, 3);
  assert.equal(items.filter(i => i.duplicateOf).length, 1);
  assert.equal((await request('calendar')).items.length, 2);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM calendar_items').n, 3);
  assert.ok(items.some(i => i.id === first.id));
});

test('Подтверждение проверки распоряжения без пунктов или с конфликтом не создаёт протокол', async t => {
  const { db, ws, add, request } = await setup(t);
  const version = add('empty', undefined, 'empty', false);
  const directive = persistDirective(db, { workspaceId: ws, documentVersionId: version.versionId, documentTitle: 'Без пунктов',
    result: { kind: 'directive', issuedAt: '2027-03-05', documentNumber: '15', assignments: [] } });
  const { items } = await request('review');
  const missing = items.find(item => item.issue_code === 'directive_assignments_missing');
  assert.equal(missing.directive_id, directive.id);
  const before = db.get('SELECT document_type FROM documents WHERE id = ?', version.documentId);
  for (const code of ['directive_assignments_missing', 'directive_identity_conflict']) {
    db.run("UPDATE review_items SET issue_code = ?, status = 'open', resolved_at = NULL WHERE id = ?", code, missing.id);
    await request('review/' + missing.id + '/resolve', 'POST', { action: 'acknowledged' });
    assert.deepEqual(db.get('SELECT document_type FROM documents WHERE id = ?', version.documentId), before);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM meetings').n, 0);
  }
});

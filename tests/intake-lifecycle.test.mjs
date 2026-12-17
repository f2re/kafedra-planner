import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';

test('Корзина и архив сохраняют исходники, проверяют права на весь объект и не дублируют данные', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'planner-intake-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'true', KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: resolve('migrations') });
  const workspaceId = ensureDefaultWorkspace(db).id;
  const app = createApp({ database: db, config, logger: { info() {}, error() {} } });
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((done) => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  async function login(username, role = 'staff') {
    const password = 'AnalysisAccessTest2026';
    const person = createPerson(db, workspaceId, { displayName: username });
    createAuthAccount(db, workspaceId, { username, password, personId: person.id, role });
    const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    assert.equal(response.status, 200);
    return { personId: person.id, headers: { cookie: response.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await response.json()).csrfToken } };
  }
  const owner = await login('intake-owner');
  const reader = await login('intake-reader');
  const executor = await login('intake-executor');
  const admin = await login('intake-admin', 'admin');
  async function api(user, path, method = 'GET', status = 200, data = {}) {
    const response = await fetch(base + '/api/' + path, {
      method, headers: { ...user.headers, 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: JSON.stringify(data) })
    });
    const payload = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(payload));
    return payload;
  }
  async function upload(content, status = 201) {
    const response = await fetch(base + '/api/directive-archive', {
      method: 'POST', headers: {
        ...owner.headers, 'content-type': 'text/plain', 'x-file-name': 'order.txt',
        'x-directive-number': 'A-11', 'x-directive-date': '2026-12-10',
        'x-directive-title': encodeURIComponent('Распоряжение по кафедре')
      }, body: content
    });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }
  const initial = await upload('Файл на проверку');
  const { documentId, versionId } = initial.document;
  const id = initial.item.id;
  const directive = 'directive-archive/' + id;
  const document = 'documents/' + documentId;
  const now = new Date().toISOString();
  db.run(`INSERT INTO assignments(id,workspace_id,directive_id,title,instruction_text,direction,status,confidence,evidence_json,created_at,updated_at)
    VALUES('assignment',?,?,'Задание','Проверить','organizational','open',1,'{}',?,?)`, workspaceId, id, now, now);
  db.run(`INSERT INTO assignment_executors(assignment_id,person_id,executor_raw,role,created_at)
    VALUES('assignment',?,'Сотрудник','executor',?)`, executor.personId, now);

  for (const [kind, key, path] of [['directive', id, directive], ['document', documentId, document]]) {
    setObjectAccess(db, workspaceId, kind, key, {
      ownerPersonId: owner.personId, grants: [{ personId: reader.personId, role: 'reader' }]
    });
    for (const user of [reader, executor]) {
      const entry = await api(user, path);
      assert.equal((entry.item || entry).canManage, false);
      await api(user, path + '/impact', 'GET', 403);
      await api(user, path + '/archive', 'POST', 403);
      await api(user, path + '/delete', 'POST', 403);
      await api(user, path + '/restore', 'POST', 403);
    }
    const entry = await api(owner, path);
    assert.equal((entry.item || entry).canManage, true);
  }
  await api(executor, document + '/ocr-corrections', 'PATCH', 403);
  await api(executor, directive, 'PATCH', 403, { title: 'Недоступно' });
  await api(executor, document + '/ocr-corrections/suggest', 'POST', 403);
  const impact = await api(owner, directive + '/impact');
  assert.equal(impact.activeAssignments, 1);
  const sourceImpact = await api(owner, document + '/impact');
  assert.equal(sourceImpact.activeAssignments, 1);
  assert.equal(sourceImpact.calendarItems, 1);
  const versions = () => db.all('SELECT id, document_id, blob_sha256, original_name FROM document_versions WHERE id = ?', versionId);
  const before = versions();
  const calendar = async () => (await api(admin, 'calendar?from=2026-12-10&to=2026-12-10')).items.filter(row => row.source_id === id);
  assert.equal((await calendar()).length, 1);
  await api(owner, directive + '/archive', 'POST');
  assert.equal((await calendar()).length, 0);
  await api(admin, directive, 'PATCH', 409, { title: 'Запрещено' });
  await api(admin, directive + '/delete', 'POST', 409, { expectedStatus: 'active' });
  for (let i = 0; i < 2; i++) await api(owner, directive + '/delete', 'POST', 200, { expectedStatus: 'archived' });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_log WHERE subject_id=? AND action='directive.deleted'", id).n, 1);
  assert.equal((await api(admin, 'directive-archive')).items.length, 0);
  const trashed = (await api(owner, 'directive-archive?status=deleted')).items[0];
  assert.equal(trashed.id, id);
  assert.equal(trashed.canManage, true);
  assert.equal(trashed.canEdit, false);
  const duplicate = await upload('Файл на проверку', 200);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.item.status, 'deleted');
  const replacement = await upload('Верный файл');
  await api(owner, directive + '/restore', 'POST', 409);
  await api(admin, 'directive-archive/' + replacement.item.id + '/delete', 'POST');
  await api(admin, directive + '/restore', 'POST');
  assert.equal((await calendar()).length, 1);

  db.run("UPDATE document_versions SET processing_status='failed' WHERE id=?", versionId);
  await api(owner, document + '/delete', 'POST');
  assert.equal((await calendar()).length, 0);
  assert.equal((await api(admin, 'documents?lifecycle=deleted')).items[0].id, documentId);
  await api(owner, document + '/reprocess', 'POST', 409);
  const support = { targetKind: 'document', targetId: documentId, documentDate: '2026-12-01', documentNumber: '12/26' };
  await api(owner, 'supporting-documents', 'POST', 409, support);
  db.run(`INSERT INTO document_templates(id,workspace_id,name,code,matcher_json,fields_json,created_at,updated_at)
    VALUES('t',?,'Срок','term','{}','[{"key":"term"}]',?,?)`, workspaceId, now, now);
  db.run(`INSERT INTO template_extractions(id,workspace_id,template_id,document_version_id,values_json,missing_json,created_at)
    VALUES('e',?,'t',?,'{"term":"10"}','[]',?)`, workspaceId, versionId, now);
  await api(owner, 'template-extractions/e/fields/term', 'PATCH', 409, { value: '12' });
  await api(owner, document, 'PATCH', 409, { title: 'Недоступно' });
  await api(admin, document + '/restore', 'POST');
  assert.equal((await calendar()).length, 1);
  await api(owner, 'template-extractions/e/fields/term', 'PATCH', 200, { value: '12' });
  await api(owner, 'supporting-documents', 'POST', 201, support);
  assert.deepEqual(versions(), before);
  assert.equal(db.get("SELECT directive_id FROM assignments WHERE id='assignment'").directive_id, id);

  const plan = await api(owner, 'plans', 'POST', 201, {
    title: 'Рабочий план', planKind: 'department', periodKind: 'calendar', yearStart: 2027, accessScope: 'workspace'
  });
  const path = 'plans/' + plan.id;
  const event = await api(owner, path + '/items', 'POST', 201, { title: 'Подготовить доклад', dueDate: '2027-01-19', executionMode: 'track' });
  assert.equal((await api(reader, path)).canManage, false);
  await api(reader, path + '/delete', 'POST', 403);
  await api(owner, path + '/delete', 'POST');
  assert.equal((await api(admin, 'plans?status=deleted')).items[0].id, plan.id);
  await api(admin, path, 'PATCH', 409, { title: 'Скрытый план' });
  await api(owner, 'supporting-documents', 'POST', 409, { ...support, targetKind: 'plan_item', targetId: event.id });
  await api(admin, path + '/restore', 'POST');
  assert.equal((await api(owner, path)).items[0].id, event.id);
  assert.deepEqual(db.foreignKeyCheck(), []);
});

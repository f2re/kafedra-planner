import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { processDocumentJob } from '../apps/worker/src/processor.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';

test('Ведомость из общей загрузки видна владельцу и администратору. Чтение не разрешает удаление, замещение или чужие сводки', async t => {
  const root = await mkdtemp(join(tmpdir(), 'grade-owner-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'true', KAFEDRA_AUTH_MODE: 'accounts',
    KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_PREVIEW_ENABLED: 'false' });
  const database = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(database).id;
  const logger = { info() {}, error() {}, warn() {} };
  const app = createApp({ database, config, logger });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
    database.close();
    await rm(root, { recursive: true, force: true });
  });
  const api = 'http://127.0.0.1:' + app.address().port + '/api/';
  async function login(username, role = 'staff') {
    const personId = createPerson(database, ws, { displayName: username }).id;
    const password = 'Grade-access-fixture-2027';
    createAuthAccount(database, ws, { username, personId, password, role });
    const res = await fetch(api + 'auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    assert.equal(res.status, 200);
    const headers = { cookie: res.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await res.json()).csrfToken };
    return { personId, headers };
  }
  const owner = await login('sheet-owner');
  const other = await login('sheet-reader');
  const admin = await login('sheet-admin', 'admin');
  const path = 'academic-performance';
  async function request(actor, route, body, status = 200) {
    const response = await fetch(api + route, { method: body ? 'POST' : 'GET',
      headers: { ...actor.headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, route + ' ' + JSON.stringify(result).slice(0, 240));
    return result;
  }
  async function upload(actor) {
    const uploaded = await fetch(api + 'documents', { method: 'POST',
      headers: { ...actor.headers, 'content-type': 'text/csv', 'x-file-name': 'grades.csv' },
      body: 'ФИО;Тема 1;Тема 1\nПетрова Анна Сергеевна;4;5\nИванов Иван Иванович;3;4' });
    assert.equal(uploaded.status, 202);
    const source = await uploaded.json();
    const job = database.get('SELECT payload_json FROM jobs WHERE id = ?', source.jobId);
    await processDocumentJob(database, JSON.parse(job.payload_json), logger, config);
    assert.equal(database.get('SELECT document_type FROM documents WHERE id = ?', source.documentId).document_type, 'academic_performance');
    return source.documentId;
  }
  const documentId = await upload(owner);
  const manual = value => ({ mode: 'manual', value });
  const payload = { documentId, idempotencyKey: 'first-journal',
    metadata: { academicYear: manual('2026/2027'), semester: manual('1'), groupCode: manual('М-25') },
    profile: { sheetName: 'Таблица', headerRow: 1, studentColumn: 1, disciplineName: 'Метеорология', mode: 'topics',
      disciplines: [2, 3].map(column => ({ column, name: 'Тема 1' })) } };
  const result = await request(owner, path, payload, 201);
  const item = path + '/' + result.id;
  assert.equal(result.canManage, true);
  assert.equal(result.discipline_count, 1);
  assert.equal(result.accepted_cells, 4);
  assert.deepEqual((await request(other, path + '/totals')).rows, []);
  await request(other, path + '/export?format=json', undefined, 404);
  await request(other, item, undefined, 403);
  await request(other, path + '/analyze', { documentId }, 403);
  const second = await upload(other);
  await request(other, path, { ...payload, documentId: second, idempotencyKey: 'cannot-replace' }, 403);
  setObjectAccess(database, ws, 'document', documentId, {
    ownerPersonId: owner.personId, grants: [{ personId: other.personId, role: 'reader' }]
  });
  const viewed = await request(other, item);
  assert.equal(viewed.canManage, false);
  assert.equal(viewed.canEdit, false);
  for (const action of ['archive', 'delete', 'restore']) await request(other, item + '/' + action, {}, 403);
  await request(other, path, payload, 403);
  await request(owner, item + '/archive', {});
  assert.equal((await request(owner, path)).items.length, 0);
  await request(admin, item + '/restore', {});
  await request(admin, item + '/delete', {});
  assert.ok((await request(owner, path + '?includeHistory=1')).items[0].deleted_at);
  await request(owner, item + '/restore', {});
  await request(owner, 'documents/' + documentId + '/delete', {});
  assert.equal((await request(owner, path)).items.length, 0);
  assert.deepEqual((await request(owner, path + '/totals')).rows, []);
  await request(admin, 'documents/' + documentId + '/restore', {});
  assert.equal((await request(owner, path)).items[0].id, result.id);
  assert.equal(database.get('SELECT count(*) n FROM academic_grade_records WHERE import_id = ?', result.id).n, 4);
});

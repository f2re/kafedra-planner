import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { processDocumentJob } from '../apps/worker/src/processor.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { requestDocumentReprocess } from '../packages/storage/src/documents.mjs';
import { createPerson, materializeDirectivePoints } from '../packages/work-management/src/service.mjs';

const original = [
  'РАСПОРЯЖЕНИЕ', 'от 8 августа 2026 года № 47-р', 'РАСПОРЯЖАЮСЬ:',
  '1. Подготовить отчёт до 20 августа 2026 года.',
  '2. Проверить документы.'
].join('\n');

async function setup(t, auth = false) {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-directive-intake-'));
  const config = loadConfig({
    KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: String(auth), KAFEDRA_AUTH_MODE: 'accounts',
    KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_PREVIEW_ENABLED: 'false'
  });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const logger = { info() {}, error() {} };
  const app = createApp({ database: db, config, logger });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((done) => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function upload(extra = {}, body = original, path = '/api/directive-archive') {
    const response = await fetch(base + path, {
      method: 'POST', body,
      headers: {
        'content-type': 'text/plain', 'x-file-name': '47.txt',
        'x-directive-number': encodeURIComponent('№ 47 – Р'), 'x-directive-date': '2026-08-08',
        'x-directive-title': encodeURIComponent('Оригинальное название'), 'x-directive-issuer': encodeURIComponent('Кафедра А'),
        ...extra
      }
    });
    return { status: response.status, body: await response.json() };
  }

  async function processJob(jobId) {
    const job = db.get('SELECT payload_json FROM jobs WHERE id = ?', jobId);
    await processDocumentJob(db, JSON.parse(job.payload_json), logger, config);
  }
  return { db, ws, base, upload, processJob };
}

test('Параллельная загрузка, разбор и повтор сохраняют одну карточку, пункты, правки и даты', async (t) => {
  const { db, ws, upload, processJob } = await setup(t);
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    upload({ 'idempotency-key': `try-${i}`, 'x-file-name': `copy-${i}.txt` })));
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(results.filter((r) => r.status === 200 && r.body.duplicate).length, 9);
  assert.equal(new Set(results.map((r) => r.body.item.id)).size, 1);
  const { item, document } = results.find((r) => r.status === 201).body;
  for (const table of ['documents', 'document_versions', 'jobs', 'directives', 'calendar_items']) {
    assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${table}`).n, 1, table);
  }

  await processJob(document.jobId);
  const points = db.all('SELECT * FROM assignments WHERE directive_id = ? ORDER BY source_item_no', item.id);
  assert.equal(points.length, 2);
  assert.equal(points[0].due_date, '2026-08-20');
  assert.equal(JSON.parse(points[0].evidence_json).locator.startLine, 4);
  db.run("UPDATE assignments SET title = 'Правка', directive_relevance = 'not_ours' WHERE id = ?", points[0].id);
  const retry = requestDocumentReprocess(db, { workspaceId: ws, documentId: document.documentId });
  await processJob(retry.jobId);
  const repeat = await upload({ 'x-directive-title': 'Changed', 'x-directive-number': '58' });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.item.title, 'Оригинальное название');
  assert.equal(repeat.body.item.assignments.length, 2);
  assert.equal(repeat.body.item.assignments[0].title, 'Правка');
  assert.equal(repeat.body.item.assignments[0].directive_relevance, 'not_ours');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM calendar_items').n, 2);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM search_fragments WHERE source_kind = 'directive'").n, 1);
});

test('Архив различает конфликт реквизитов, другого издателя, номер, вид и рабочую область', async (t) => {
  const { db, base, upload } = await setup(t);
  const first = await upload({ 'idempotency-key': 'upload-1' });
  const changed = `${original}\n3. Представить справку.`;
  const collision = await upload({
    'x-directive-kind': 'directive', 'x-directive-number': encodeURIComponent('47-р'),
    'x-directive-issuer': encodeURIComponent('кафедра   а')
  }, changed);
  assert.equal(collision.status, 409);
  assert.equal(collision.body.error.code, 'directive_identity_conflict');
  const wrongKey = await upload({ 'idempotency-key': 'upload-1', 'x-directive-number': '78' }, changed);
  assert.equal(wrongKey.status, 409);
  assert.equal(wrongKey.body.error.code, 'idempotency_key_conflict');
  for (const table of ['documents', 'document_versions', 'jobs', 'directives', 'calendar_items']) {
    assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${table}`).n, 1, table);
  }
  assert.equal((await upload({ 'x-directive-issuer': encodeURIComponent('Кафедра Б') }, changed)).status, 201);
  const distinct = await upload({ 'x-directive-number': '48' }, original.replace('47', '48'));
  assert.equal(distinct.status, 201);
  const patch = await fetch(`${base}/api/directive-archive/${distinct.body.item.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ documentNumber: '47-р' })
  });
  assert.equal(patch.status, 409);
  assert.equal(db.get('SELECT document_number FROM directives WHERE id = ?', distinct.body.item.id).document_number, '48');
  assert.equal((await upload({ 'x-directive-kind': 'order' }, original.replace('РАСПОРЯЖЕНИЕ', 'ПРИКАЗ'))).status, 201);
  db.run("INSERT INTO workspaces(id, code, name, created_at) VALUES ('other','other','Другая',?)", new Date().toISOString());
  const separate = await upload({ 'x-workspace-id': 'other' });
  assert.equal(separate.status, 201);
  assert.notEqual(separate.body.item.id, first.body.item.id);
});

test('Старые карточки догружают пункты только из своей версии. Общий импорт не дублирует календарь', async (t) => {
  const { db, ws, upload, processJob } = await setup(t);
  const { item, document } = (await upload()).body;
  db.run("UPDATE document_versions SET processing_status = 'processed', extracted_text = ? WHERE id = ?", original, document.versionId);
  const retry = await upload();
  assert.equal(retry.status, 200);
  assert.equal(retry.body.item.assignments.length, 2);
  assert.equal(materializeDirectivePoints(db, ws, item.id), 0);
  const generic = await upload({ 'x-document-type': 'directive' }, original, '/api/documents');
  await processJob(generic.body.jobId);
  const another = await upload({ 'x-document-type': 'directive' }, original + '\n3. Доложить.', '/api/documents');
  await processJob(another.body.jobId);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM directives').n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM calendar_items').n, 2);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM assignments').n, 2);
  assert.equal(db.get('SELECT processing_status FROM document_versions WHERE id = ?', another.body.versionId).processing_status, 'needs_review');
  assert.ok(db.get("SELECT id FROM review_items WHERE source_id = ? AND issue_code = 'directive_identity_conflict'", another.body.versionId));
  const { result_json: run } = db.get('SELECT result_json FROM extraction_runs WHERE document_version_id = ?', generic.body.versionId);
  assert.equal(JSON.parse(run).directive.duplicate, true);
  assert.equal(JSON.parse(run).directive.id, null);
});

test('Повтор закрытого распоряжения не раскрывает карточку и не даёт прав на исходник', async (t) => {
  const { db, ws, base, upload } = await setup(t, true);
  async function session(username) {
    const person = createPerson(db, ws, { displayName: username });
    const password = 'TestPassword2026';
    createAuthAccount(db, ws, { username, password, role: 'staff', personId: person.id });
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password })
    });
    assert.equal(login.status, 200);
    return { cookie: login.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await login.json()).csrfToken };
  }
  const owner = await session('owner');
  const outsider = await session('other');
  const accepted = await upload({ ...owner, 'idempotency-key': 'upload-1' });
  assert.equal(accepted.status, 201);
  const before = db.all('SELECT * FROM object_access_policies ORDER BY object_kind');
  assert.equal(before.length, 2);
  for (const key of ['upload-1', 'upload-2']) {
    const denied = await upload({ ...outsider, 'idempotency-key': key });
    assert.equal(denied.status, 403);
    assert.ok(!JSON.stringify(denied.body).includes(accepted.body.item.id));
  }
  assert.deepEqual(db.all('SELECT * FROM object_access_policies ORDER BY object_kind'), before);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM documents').n, 1);
});

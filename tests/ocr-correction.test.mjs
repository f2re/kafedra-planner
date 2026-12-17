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
import { replaceDocumentBlocks } from '../packages/storage/src/document-structure.mjs';
import { effectiveDocumentText } from '../packages/storage/src/ocr-corrections.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';
import { saveLlmSettings } from '../packages/ai/src/llm-config-store.mjs';
import { analysisSource } from '../packages/ai/src/document-analysis.mjs';
import { inspectOcrLine, suggestOcrCorrections } from '../packages/ai/src/ocr-corrections.mjs';

const machine = 'Прoверить кaфедру 12.05.2027\r\nСписoк группы\r\nПдготовить ведомость';
const corrected = 'Проверить кафедру 12.05.2027';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, auth = false) {
  const root = await mkdtemp(join(tmpdir(), 'ocr-review-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: String(auth), KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const base = await listen(t, createApp({ database: db, config, logger: { info() {}, error() {} } }));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const { documentId, versionId } = registerDocument(db, {
    workspaceId: ws, title: 'Указание', originalName: 'scan.pdf', requestedType: 'directive',
    mediaType: 'application/pdf', detectedFormat: 'pdf',
    blob: { sha256: 'f'.repeat(64), sizeBytes: 5120, storagePath: join(root, 'scan.pdf') }
  });
  db.run("UPDATE document_versions SET processing_status = 'needs_review', extracted_text = ?, ocr_status = 'partial' WHERE id = ?",
    machine, versionId);
  replaceDocumentBlocks(db, {
    documentVersionId: versionId,
    blocks: machine.split('\r\n').map((text, i) => ({
      type: 'ocr_line', text, locator: { kind: 'ocr_bbox', page: i + 1, line: 1 },
      metadata: { confidence: 94, words: i === 2 ? [{ start: 0, end: 10, confidence: 27 }] : [] }
    }))
  });
  const request = async (method = 'GET', body, status = 200, headers = {}) => {
    const url = `${base}/api/documents/${documentId}/ocr-corrections` + (method === 'POST' ? '/suggest' : '');
    const response = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  async function login(username) {
    const password = 'OcrCorrectionsTest2026';
    const personId = createPerson(db, ws, { displayName: username }).id;
    createAuthAccount(db, ws, { username, password, personId, role: 'staff' });
    const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    assert.equal(res.status, 200);
    return { personId, headers: { cookie: res.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await res.json()).csrfToken } };
  }
  return { db, ws, root, config, documentId, versionId, request, login };
}

test('Правки сохраняются отдельно, с точной строкой и историей. Повтор OCR не прикладывает правку к иному тексту', async t => {
  const { db, ws, documentId, versionId, request } = await fixture(t);
  const source = await request();
  assert.equal(source.rows[0].suggestion, corrected);
  assert.equal(source.rows[2].suspicious, true);
  assert.equal(source.rows[2].page, 3);
  assert.deepEqual(source.rows[2].marks, [[0, 10]]);
  const change = { versionId, revision: source.revision, line: 1, text: corrected };
  await request('PATCH', { ...change, text: 'Две\nстроки' }, 400);
  await request('PATCH', { ...change, versionId: 'foreign' }, 409);
  const saved = await request('PATCH', change);
  await request('PATCH', { ...change, text: 'Чужое исправление' }, 409);
  assert.equal(saved.history.length, 1);
  assert.equal(saved.history[0].page, 1);
  assert.equal(saved.history[0].before, source.rows[0].original);
  const changed = machine.replace(source.rows[0].original, corrected);
  assert.equal(effectiveDocumentText(db, ws, versionId, machine), changed);
  assert.equal(analysisSource(db, ws, versionId).text, changed);
  assert.equal(effectiveDocumentText(db, 'other', versionId, machine), machine);
  assert.equal(db.get('SELECT extracted_text FROM document_versions WHERE id = ?', versionId).extracted_text, machine);
  assert.equal(db.get('SELECT text FROM document_blocks WHERE document_version_id = ? AND sequence_no=1', versionId).text,
    source.rows[0].original);
  db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", documentId);
  assert.equal((await request()).canEdit, false);
  await request('PATCH', { ...change, revision: saved.revision }, 409);
  db.run("UPDATE documents SET lifecycle_status = 'active' WHERE id = ?", documentId);
  const another = machine + '\nЕщё одна строка';
  db.run('UPDATE document_versions SET extracted_text = ? WHERE id = ?', another, versionId);
  assert.equal(effectiveDocumentText(db, ws, versionId, another), another);
  assert.equal((await request()).history[0].applicable, 0);
  await request('PATCH', { ...change, revision: saved.revision }, 409);
  db.run('UPDATE document_versions SET extracted_text = ? WHERE id = ?', machine, versionId);
  const restored = await request('PATCH', { ...change, revision: saved.revision, text: source.rows[0].original });
  assert.equal(restored.history.length, 2);
  assert.equal(effectiveDocumentText(db, ws, versionId, machine), machine);
  assert.equal(db.get("SELECT COUNT(*) n FROM audit_log WHERE action='document.ocr_corrected'").n, 2);
});

test('Точные ссылки ИИ ограничены словами, выдуманные замены и числа не проходят. Получение подсказки не подтверждает её', async t => {
  const { root, config, db, versionId, request } = await fixture(t);
  let sent;
  const endpoint = await listen(t, createServer(async (req, res) => {
    let json = '';
    for await (const chunk of req) json += chunk;
    sent = JSON.parse(JSON.parse(json).messages[1].content);
    const content = JSON.stringify({ edits: [
      { ref: 1, before: 'чужое', after: 'слово' },
      { ref: 2, before: 'Пдготовить', after: 'Подготовить' },
      { ref: 3, before: 'Пдготовить', after: '999999' }
    ] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }));
  saveLlmSettings(root, { llmEnabled: true, llmEndpoint: endpoint }, config);
  const { revision } = await request();
  const { modelStatus, suggestions } = await request('POST', { versionId, revision, lines: [2, 3] });
  assert.equal(sent.length, 2);
  assert.doesNotMatch(JSON.stringify(sent), /12\.05|Прoверить/u);
  assert.equal(modelStatus, 'partial');
  assert.equal(suggestions[0].text, 'Список группы');
  assert.equal(suggestions[1].text, 'Подготовить ведомость');
  assert.equal(suggestions[1].fromModel, true);
  assert.equal((await request()).history.length, 0);
  await request('PATCH', { versionId, revision, line: 3, text: suggestions[1].text });
  assert.equal(db.get("SELECT count(*) n FROM jobs WHERE kind='enrich_document' AND status='queued'").n, 1);
});

test('Читатель видит исправления без возможности изменять, утрата доступа закрывает историю', async t => {
  const { login, request, db, ws, documentId } = await fixture(t, true);
  const owner = await login('ocr-owner');
  const reader = await login('ocr-reader');
  const share = grants => setObjectAccess(db, ws, 'document', documentId, { ownerPersonId: owner.personId, grants });
  share([{ personId: reader.personId, role: 'reader' }]);
  const { canEdit, revision, versionId } = await request('GET', null, 200, reader.headers);
  assert.equal(canEdit, false);
  const body = { revision, versionId, line: 1, text: corrected };
  await request('POST', { ...body, lines: [1] }, 403, reader.headers);
  await request('PATCH', body, 403, reader.headers);
  await request('PATCH', body, 403, { cookie: owner.headers.cookie });
  await request('PATCH', body, 200, owner.headers);
  const reviewed = await request('GET', null, 200, reader.headers);
  assert.equal(reviewed.history[0].author, 'ocr-owner');
  assert.equal(reviewed.rows[0].text, corrected);
  share([]);
  assert.doesNotMatch(JSON.stringify(await request('GET', null, 403, reader.headers)), /кафедр|ocr-owner|05\.2027/u);
});

test('Числа и номера не заменяются, при выключенной или некорректной модели сетевого запроса нет, удалённый адрес поддерживается', async () => {
  const uncertain = inspectOcrLine('5 �', { uncertain: [[0, 1]] });
  assert.deepEqual(uncertain.marks, [[0, 1], [2, 3]]);
  assert.deepEqual(uncertain.candidates, []);
  const text = 'Группа АБ-120, 09.02.2027, оценка 5, п0дготовить.';
  const { candidates, suggestion } = inspectOcrLine(text);
  assert.equal(suggestion, 'Группа АБ-120, 09.02.2027, оценка 5, подготовить.');
  let calls = 0;
  const fetchImpl = async () => { calls++; };
  for (const llmEndpoint of ['', 'file:///tmp/model']) {
    const result = await suggestOcrCorrections({
      rows: [{ line: 1, text, candidates }], config: { llmEnabled: true, llmEndpoint }, fetchImpl
    });
    assert.equal(result.suggestions[0].text, suggestion);
  }
  assert.equal(calls, 0);
  let remoteUrl;
  const remoteResult = await suggestOcrCorrections({
    rows: [{ line: 1, text, candidates }],
    config: { llmEnabled: true, llmEndpoint: 'https://example.org/v1', llmModel: 'remote-ocr' },
    fetchImpl: async (url, opts) => {
      remoteUrl = url;
      assert.equal(JSON.parse(opts.body).model, 'remote-ocr');
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ edits: [] }) } }] }));
    }
  });
  assert.equal(remoteUrl, 'https://example.org/v1/chat/completions');
  assert.equal(remoteResult.modelStatus, 'used');
});

test('Запоздалый ответ модели не попадает в редактор после параллельного исправления', async t => {
  const { root, config, versionId, request } = await fixture(t);
  const { revision } = await request();
  const endpoint = await listen(t, createServer(async (req, res) => {
    for await (const chunk of req) assert.ok(chunk.length);
    await request('PATCH', { versionId, revision, line: 1, text: corrected });
    const content = JSON.stringify({ edits: [{ ref: 1, before: 'Списoк', after: 'Список' }] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }));
  saveLlmSettings(root, { llmEnabled: true, llmEndpoint: endpoint }, config);
  const response = await request('POST', { versionId, revision, lines: [2] }, 409);
  assert.equal(response.error.code, 'ocr_text_changed');
  assert.equal(response.suggestions, undefined);
  assert.equal((await request()).history.length, 1);
});

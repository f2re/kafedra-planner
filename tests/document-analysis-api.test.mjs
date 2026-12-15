import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { processDocumentAnalysisJob } from '../apps/worker/src/document-llm-job.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { acquireJob, completeJob } from '../packages/storage/src/jobs.mjs';
import { queueDocumentAnalysis } from '../packages/ai/src/document-analysis.mjs';
import { saveLlmSettings } from '../packages/ai/src/llm-config-store.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';

test('Разбор документа наследует права, проверяет версию и повторяет только фоновое задание', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'planner-analysis-api-'));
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
  async function login(username) {
    const password = 'AnalysisAccessTest2026';
    const person = createPerson(db, workspaceId, { displayName: username });
    createAuthAccount(db, workspaceId, { username, password, personId: person.id, role: 'staff' });
    const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }) });
    assert.equal(response.status, 200);
    return { personId: person.id, headers: { cookie: response.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await response.json()).csrfToken } };
  }
  const owner = await login('analysis-owner');
  const reader = await login('analysis-reader');
  const quote = 'Срок передачи 16 ноября';
  const { documentId, versionId, jobId } = registerDocument(db, { workspaceId, title: 'Личная записка',
    originalName: 'note.txt', mediaType: 'text/plain', detectedFormat: 'text',
    blob: { sha256: 'a'.repeat(64), sizeBytes: Buffer.byteLength(quote), storagePath: join(root, 'note.txt') } });
  const share = (grants) => setObjectAccess(db, workspaceId, 'document', documentId, { ownerPersonId: owner.personId, grants });
  share([{ personId: reader.personId, role: 'reader' }]);
  async function request(headers, status = 200, method = 'GET', version = versionId) {
    const url = `${base}/api/documents/${documentId}/analysis?versionId=${version}`;
    const response = await fetch(url, { headers, method });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  db.run("UPDATE document_versions SET extracted_text = ?, processing_status = 'processed' WHERE id = ?", quote, versionId);
  completeJob(db, jobId);
  assert.equal((await request(owner.headers)).documentAnalysis.status, 'disabled');
  saveLlmSettings(root, { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8081', llmApiKey: 'secret-key' }, config);
  assert.equal((await request(owner.headers)).documentAnalysis.status, 'waiting');
  queueDocumentAnalysis(db, workspaceId, versionId, config);
  const job = acquireJob(db, 'api-test', 120);
  const item = { label: 'Срок', quote, startLine: 1, endLine: 1 };
  const content = JSON.stringify({ items: [{ label: item.label, quote }, { label: 'Срок', quote: 'Нет в исходнике' }] });
  await processDocumentAnalysisJob(db, job, null, config, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content } }] })
  });
  await request({}, 401);
  const visible = await request(reader.headers);
  assert.equal(visible.versionId, versionId);
  assert.equal(visible.versionNo, 1);
  assert.equal(visible.canRetry, false);
  assert.equal(visible.documentAnalysis.status, 'partial');
  assert.deepEqual(visible.documentAnalysis.items, [item]);
  assert.doesNotMatch(JSON.stringify(visible), /Нет в исходнике|secret-key|127\.0\.0\.1/u);
  await request(reader.headers, 403, 'POST');
  share([]);
  const hidden = await request(reader.headers, 403);
  assert.doesNotMatch(JSON.stringify(hidden), /Личная записка|Срок передачи|note\.txt/u);
  assert.equal((await request(owner.headers)).canRetry, true);
  await request({ cookie: owner.headers.cookie }, 403, 'POST');
  await request(owner.headers, 409, 'POST', 'stale');
  assert.equal(db.get('SELECT status FROM jobs WHERE id = ?', job.id).status, 'completed');
  db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", documentId);
  const archived = await request(owner.headers);
  assert.equal(archived.canRetry, false);
  assert.deepEqual(archived.documentAnalysis.items, [item]);
  await request(owner.headers, 409, 'POST');
  db.run("UPDATE documents SET lifecycle_status = 'active' WHERE id = ?", documentId);
  for (let i = 0; i < 2; i++) {
    const retried = await request(owner.headers, 200, 'POST');
    assert.equal(retried.documentAnalysis.status, 'queued');
    assert.deepEqual(retried.documentAnalysis.items, [item]);
  }
  assert.equal(db.get('SELECT COUNT(*) n FROM jobs').n, 2);
  assert.equal(db.get('SELECT COUNT(*) n FROM llm_extraction_runs').n, 1);
  assert.equal(db.get('SELECT processing_status FROM document_versions WHERE id = ?', versionId).processing_status, 'processed');
  db.run("UPDATE document_versions SET processing_status = 'extracting' WHERE id = ?", versionId);
  const recognizing = await request(owner.headers);
  assert.deepEqual(recognizing.documentAnalysis, { status: 'extracting', items: [] });
  await request(owner.headers, 409, 'POST');
  db.run("UPDATE document_versions SET processing_status = 'processed', extracted_text = 'Новая строка' WHERE id = ?", versionId);
  assert.equal((await request(owner.headers)).documentAnalysis.status, 'waiting');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { acquireJob, completeJob } from '../packages/storage/src/jobs.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { saveLlmSettings } from '../packages/ai/src/llm-config-store.mjs';
import {
  documentAnalysis, queueDocumentAnalysis, retryDocumentAnalysis, sweepDocumentAnalysis
} from '../packages/ai/src/document-analysis.mjs';
import { processDocumentAnalysisJob } from '../apps/worker/src/document-llm-job.mjs';
import { dispatchJob } from '../apps/worker/src/processor.mjs';

const logger = { info() {}, warn() {} };
const sentence = 'Представить отчёт до 21 ноября.';
const response = (output) => new Response(JSON.stringify({ choices: [
  { finish_reason: 'stop', message: { content: JSON.stringify(output) } }
] }));
const quote = { label: 'Срок', quote: sentence };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'planner-document-ai-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: dir, KAFEDRA_PREVIEW_ENABLED: 'false',
    KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_LLM_ENABLED: 'true', KAFEDRA_LLM_ENDPOINT: 'http://127.0.0.1:8081' });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const workspace = ensureDefaultWorkspace(db).id;
  let sequence = 0;
  const ingest = async (text, requestedType = 'auto', settings = config) => {
    const path = join(dir, `source-${++sequence}.txt`);
    await writeFile(path, text);
    const doc = registerDocument(db, {
      workspaceId: workspace, title: 'Материал', originalName: 'source.txt',
      mediaType: 'text/plain', detectedFormat: 'text', requestedType,
      blob: { sha256: createHash('sha256').update(text).digest('hex'),
        storagePath: path, sizeBytes: Buffer.byteLength(text) }
    });
    await dispatchJob(db, db.get('SELECT * FROM jobs WHERE id = ?', doc.jobId), logger, settings);
    completeJob(db, doc.jobId);
    return doc;
  };
  const acquire = (worker = 'worker-1', now = new Date()) => acquireJob(db, worker, 10, now,
    { exclusiveKinds: ['enrich_plan', 'enrich_document'] });
  const process = (job, fetchImpl) => processDocumentAnalysisJob(db, job, logger, config, { fetchImpl });
  const read = (doc) => documentAnalysis(db, workspace, doc.versionId);
  const retry = (doc) => retryDocumentAnalysis(db, workspace, doc.versionId, config);
  const ready = () => db.run("UPDATE jobs SET available_at = '2000-01-01' WHERE kind = 'enrich_document'");
  return { db, config, workspace, ingest, acquire, process, read, retry, ready };
}

test('local backfill collects the entire active set after enablement without exporting the archive', async (t) => {
  const { db, config, workspace, ingest, read, acquire, process } = await fixture(t);
  const remote = { ...config, llmEndpoint: 'https://external.example' };
  const docs = [];
  for (let i = 0; i < 27; i++) docs.push(await ingest(sentence + i, 'auto', remote));
  const [archived, generated, noText] = docs;
  db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", archived.documentId);
  db.run("UPDATE document_versions SET structure_status = 'generated' WHERE id = ?", generated.versionId);
  db.run("UPDATE document_versions SET extracted_text = '' WHERE id = ?", noText.versionId);
  assert.equal(sweepDocumentAnalysis(db, remote), 0);
  assert.equal(acquire(), null);
  const first = sweepDocumentAnalysis(db, config);
  assert.ok(first > 0);
  assert.equal(sweepDocumentAnalysis(db, config, first), 0);
  sweepDocumentAnalysis(db, config);
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE kind = 'enrich_document'").n, 24);
  for (const doc of docs.slice(0, 3)) assert.equal(read(doc), null);
  const job = acquire();
  const payload = JSON.parse(job.payload_json);
  assert.equal(documentAnalysis(db, 'another', payload.versionId), null);
  assert.ok(!job.payload_json.includes(sentence));
  await process(job, async () => response({ items: [quote] }));
  assert.equal(documentAnalysis(db, workspace, payload.versionId).status, 'completed');
  assert.equal(queueDocumentAnalysis(db, workspace, payload.versionId, config, true), false);
  db.run("UPDATE documents SET lifecycle_status = 'active' WHERE id = ?", archived.documentId);
  sweepDocumentAnalysis(db, config);
  assert.equal(read(archived).status, 'queued');
});

test('a slow model leaves directives and protocols available and never overwrites manual corrections', async (t) => {
  const { db, ingest, acquire, read, process } = await fixture(t);
  for (const protocol of [false, true]) {
    const header = protocol ? 'ПРОТОКОЛ № 3\nЗаседание кафедры\nПОСТАНОВИЛИ:' : 'ПРИКАЗ № 8\nПРИКАЗЫВАЮ:';
    const doc = await ingest(header + '\n1. ' + sentence, protocol ? 'protocol' : 'order');
    const table = protocol ? 'meetings' : 'directives';
    const lookup = () => db.get(`SELECT * FROM ${table} WHERE source_document_version_id = ?`, doc.versionId);
    assert.ok(lookup());
    assert.equal(read(doc).status, 'queued');
    const job = acquire();
    assert.equal(job.kind, 'enrich_document');
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const pending = process(job, () => held);
    assert.equal(read(doc).status, 'running');
    assert.equal(acquire('other-worker'), null);
    db.run(`UPDATE ${table} SET title = 'Исправлено вручную' WHERE source_document_version_id = ?`, doc.versionId);
    const working = lookup();
    const another = await ingest('Письмо факультета', 'auto', { llmEnabled: false });
    assert.equal(db.get('SELECT extracted_text FROM document_versions WHERE id = ?', another.versionId).extracted_text,
      'Письмо факультета');
    release(response(protocol ? { chairperson: 'Неизвестный', agendaItems: [{ itemNo: 1, sourceQuote: sentence }] }
      : { title: 'Новая версия', assignments: [{ executors: [], sourceQuote: sentence }] }));
    await pending;
    assert.deepEqual(lookup(), working);
    assert.deepEqual(read(doc).items, [{ label: protocol ? 'Вопрос повестки' : 'Поручение',
      quote: sentence, startLine: protocol ? 4 : 3, endLine: protocol ? 4 : 3 }]);
    const stored = JSON.parse(db.get('SELECT response_json FROM llm_extraction_runs WHERE document_version_id = ?',
      doc.versionId).response_json);
    assert.equal((protocol ? stored.agendaItems : stored.assignments)[0].sourceQuote, sentence);
    assert.equal(db.get("SELECT COUNT(*) n FROM review_items WHERE source_id = ? AND issue_code LIKE 'llm_%'",
      doc.versionId).n, 0);
    const stale = await process(job, () => assert.fail('duplicate dispatch'));
    assert.equal(stale.status, 'skipped');
  }
  assert.equal(db.get('SELECT COUNT(*) n FROM llm_extraction_runs').n, 2);
});

test('restart reclaims the expired slot and fences late replies, archives and changed settings', async (t) => {
  const { db, config, ingest, acquire, read, process } = await fixture(t);
  const doc = await ingest(sentence);
  const initial = acquire();
  let send;
  const held = new Promise((resolve) => { send = resolve; });
  const obsolete = process(initial, () => held);
  const lease = db.get('SELECT lease_until FROM jobs WHERE id = ?', initial.id);
  assert.ok(Date.parse(lease.lease_until) > Date.now() + config.llmTimeoutMs);
  db.run("UPDATE jobs SET lease_until = '2000-01-01' WHERE id = ?", initial.id);
  const reclaimed = acquire('worker-after-restart');
  assert.equal(reclaimed.id, initial.id);
  send(response({ items: [quote] }));
  assert.equal((await obsolete).status, 'skipped');
  assert.equal(read(doc).status, 'running');
  await process(reclaimed, async () => {
    db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", doc.documentId);
    return response({ items: [quote] });
  });
  assert.equal(read(doc), null);
  db.run("UPDATE documents SET lifecycle_status = 'active' WHERE id = ?", doc.documentId);
  sweepDocumentAnalysis(db, config);
  saveLlmSettings(config.dataDir, { llmEndpoint: 'https://external.example' }, config);
  await process(acquire(), () => assert.fail('remote endpoint'));
  assert.equal(db.get('SELECT COUNT(*) n FROM llm_extraction_runs').n, 0);
  saveLlmSettings(config.dataDir, { llmEndpoint: 'http://localhost:8888/v1' }, config);
  sweepDocumentAnalysis(db, config);
  let endpoint;
  await process(acquire(), async (url) => { endpoint = url; return response({ items: [quote] }); });
  assert.equal(endpoint, 'http://localhost:8888/v1/chat/completions');
  assert.equal(read(doc).status, 'completed');
});

test('bounded retry isolates an unavailable model and does not expose its raw exception', async (t) => {
  const { db, ingest, acquire, read, process, retry, ready } = await fixture(t);
  const first = await ingest(sentence);
  for (let attempt = 1; attempt <= 3; attempt++) {
    ready();
    const job = acquire();
    await process(job, () => { throw new Error('private credentials'); });
    assert.doesNotMatch(db.get('SELECT last_error FROM jobs WHERE id = ?', job.id).last_error, /credentials/u);
    assert.equal(read(first).status, attempt === 3 ? 'failed' : 'retry');
    if (attempt === 2) {
      const retryAt = db.get('SELECT available_at FROM jobs WHERE id = ?', job.id).available_at;
      assert.ok(Date.parse(retryAt) - Date.now() > 175_000);
    }
    if (attempt === 1) {
      const second = await ingest(sentence);
      await process(acquire(), async () => response({ items: [quote] }));
      assert.equal(read(second).status, 'completed');
    }
  }
  assert.equal(retry(first).status, 'queued');
  assert.equal(retry(first).status, 'queued');
  const restored = acquire();
  assert.equal(restored.attempts, 1);
  await process(restored, async () => response({ items: [quote] }));
  assert.equal(read(first).status, 'completed');
  assert.equal(acquire(), null);
  assert.ok(db.quickCheck());
  assert.deepEqual(db.foreignKeyCheck(), []);
});

test('long input proceeds past a bad section, yields to other documents and retains verified passages', async (t) => {
  const { db, ingest, acquire, read, process, retry, ready } = await fixture(t);
  const tail = 'Ответственный Иванов Иван Иванович';
  const doc = await ingest(sentence + '\n' + 'д'.repeat(3800) + '\n' + tail);
  const first = acquire();
  const another = await ingest('Независимый документ');
  const sections = [];
  const handle = async (_url, options) => {
    const fragment = JSON.parse(options.body).messages[1].content;
    sections.push(fragment);
    if (fragment.includes(sentence)) return response({ items: [quote] });
    if (fragment.includes(tail)) return response({ items: [{ label: 'Ответственный', quote: tail }] });
    return response({ items: [{ ...quote, quote: 'Предложение, которого нет' }] });
  };
  await process(first, handle);
  assert.equal(read(doc).status, 'queued');
  const afterPoll = acquire('worker-1', new Date(Date.now() + 1500));
  await process(afterPoll, async () => response({ items: [] }));
  assert.equal(read(another).status, 'completed');
  for (let i = 0; i < 10 && read(doc).status === 'queued'; i++) {
    ready();
    await process(acquire(), handle);
  }
  assert.equal(sections.join(''), db.get('SELECT extracted_text FROM document_versions WHERE id = ?', doc.versionId).extracted_text);
  assert.equal(read(doc).status, 'partial');
  assert.deepEqual(read(doc).items.map(({ startLine, quote }) => [startLine, quote]), [[1, sentence], [3, tail]]);
  assert.equal(retry(doc).status, 'queued');
  const retried = [];
  for (let i = 0; i < 10 && read(doc).status === 'queued'; i++) {
    ready();
    await process(acquire(), async (_url, options) => {
      retried.push(JSON.parse(options.body).messages[1].content);
      return response({ items: [] });
    });
  }
  assert.equal(retried.join(''), sections.filter((part) => !part.includes(sentence) && !part.includes(tail)).join(''));
  assert.equal(read(doc).status, 'completed');
  assert.equal(read(doc).items.length, 2);
});

test('reprocessing under the same version never exposes stale excerpts or deletes the prior run', async (t) => {
  const { db, config, workspace, ingest, acquire, read, process } = await fixture(t);
  const doc = await ingest(sentence);
  await process(acquire(), async () => response({ items: [quote] }));
  const change = (text) => db.run('UPDATE document_versions SET extracted_text = ? WHERE id = ?', text, doc.versionId);
  change('');
  assert.equal(read(doc), null);
  change('Совершенно другой документ');
  assert.equal(read(doc), null);
  saveLlmSettings(config.dataDir, { llmEnabled: false }, config);
  queueDocumentAnalysis(db, workspace, doc.versionId, config, true);
  assert.equal(acquire(), null);
  saveLlmSettings(config.dataDir, { llmEnabled: true }, config);
  sweepDocumentAnalysis(db, config);
  await process(acquire(), async () => {
    saveLlmSettings(config.dataDir, { llmEnabled: false }, config);
    return response({ items: [] });
  });
  assert.equal(read(doc), null);
  saveLlmSettings(config.dataDir, { llmEnabled: true }, config);
  sweepDocumentAnalysis(db, config);
  await process(acquire(), async () => response({ items: [] }));
  assert.equal(read(doc).status, 'completed');
  assert.deepEqual(read(doc).items, []);
  assert.equal(db.get('SELECT COUNT(*) n FROM llm_extraction_runs').n, 2);
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE kind = 'enrich_document'").n, 1);
});

test('a rejected directive keeps only verified excerpts and retry never creates a review item', async (t) => {
  const { db, ingest, read, process, acquire, retry } = await fixture(t);
  const doc = await ingest('ПРИКАЗ № 8\nПРИКАЗЫВАЮ:\n1. ' + sentence, 'order');
  const good = { executors: [], sourceQuote: sentence };
  await process(acquire(), async () => response({ assignments: [good, { ...good, sourceQuote: 'Выдуманная строка' }] }));
  assert.equal(read(doc).status, 'partial');
  assert.deepEqual(read(doc).items.map((item) => item.quote), [sentence]);
  assert.doesNotMatch(db.get('SELECT response_json FROM llm_extraction_runs').response_json, /Выдуманная/u);
  retry(doc);
  await process(acquire(), async () => response({ assignments: [good] }));
  assert.equal(read(doc).status, 'completed');
  assert.equal(read(doc).items.length, 1);
  assert.equal(db.get("SELECT COUNT(*) n FROM review_items WHERE issue_code LIKE 'llm_%'").n, 0);
});

test('truncated answers never starve later fragments or count missing ranges as complete', async (t) => {
  const { db, ingest, read, config, acquire, ready } = await fixture(t);
  const doc = await ingest('А'.repeat(160) + '\n' + sentence);
  const narrow = { ...config, llmContextSize: 2048 };
  const section = async (settings, fetchImpl) => {
    ready();
    return processDocumentAnalysisJob(db, acquire(), logger, settings, { fetchImpl });
  };
  await section(narrow, async () => new Response(JSON.stringify({ choices: [
    { finish_reason: 'length', message: { content: '{"items":[' } }
  ] })));
  assert.equal(read(doc).status, 'queued');
  for (let step = 0; step < 10 && read(doc).status === 'queued'; step++) {
    await section(narrow, async (_url, options) =>
      response({ items: JSON.parse(options.body).messages[1].content.includes(sentence) ? [quote] : [] }));
  }
  assert.equal(read(doc).status, 'partial');
  assert.equal(read(doc).items[0].quote, sentence);
  retryDocumentAnalysis(db, ensureDefaultWorkspace(db).id, doc.versionId, config);
  await section(config, async () => response({ items: [] }));
  assert.equal(read(doc).status, 'completed');
  assert.equal(read(doc).items[0].quote, sentence);
});

test('a separate connection replacing the extracted text during inference invalidates the reply', async (t) => {
  const { db, config, ingest, acquire, process, read } = await fixture(t);
  const doc = await ingest(sentence);
  const other = new Database(config.databasePath);
  try {
    const result = await process(acquire(), async () => {
      other.run('UPDATE document_versions SET extracted_text = ? WHERE id = ?', sentence.replace('21', '22'), doc.versionId);
      return response({ items: [quote] });
    });
    assert.equal(result.status, 'skipped');
    assert.equal(read(doc), null);
    assert.equal(db.get('SELECT COUNT(*) n FROM llm_extraction_runs').n, 0);
    sweepDocumentAnalysis(db, config);
    assert.equal(read(doc).status, 'queued');
  } finally { other.close(); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { listCalendarItems } from '../packages/calendar/src/service.mjs';
import { persistPlan, listPlans, listPlanSourceRows, materializePlanSourceRow } from '../packages/plans/src/service.mjs';
import { workingPlan } from '../packages/plans/src/queries.mjs';
import { listAssignments } from '../packages/work-management/src/service.mjs';
import { persistPlanSourceRows } from '../packages/plans/src/source-rows.mjs';
import { planGenerationInput, setPlanItemExecution } from '../packages/plans/src/manual.mjs';
import { createMonthlyPlan, getMonthlyPlan, listPlanEvents } from '../packages/plans/src/monthly.mjs';
import { enqueuePlanRelevance, planRelevance, processPlanRelevanceJob } from '../packages/plans/src/relevance.mjs';

const admin = { authenticated: true, enabled: false, role: 'admin' };
const config = { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8080', llmContextSize: 16384 };

function fixture(t) {
  const db = new Database(':memory:', { migrationsDir: resolve('migrations') });
  const workspaceId = ensureDefaultWorkspace(db).id;
  t.after(() => {
    assert.deepEqual(db.foreignKeyCheck(), []);
    assert.equal(db.quickCheck(), true);
    db.close();
  });
  db.run(`INSERT INTO file_blobs(sha256,size_bytes,media_type,storage_path,created_at)
    VALUES ('planblob',1,'text/plain','/tmp/plan',CURRENT_TIMESTAMP)`);
  db.run(`INSERT INTO documents(id,workspace_id,title,document_type,status,current_version_id,created_at,updated_at)
    VALUES ('doc',?,'План университета','plan','processing','ver',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, workspaceId);
  db.run(`INSERT INTO document_versions(id,document_id,version_no,blob_sha256,original_name,media_type,detected_format,processing_status,uploaded_at)
    VALUES ('ver','doc',1,'planblob','plan.txt','text/plain','text','extracting',CURRENT_TIMESTAMP)`);
  const rows = [
    { title: 'Семинар по оптике', startsAt: '2026-11-21', responsibleRaw: 'Кафедра физики' },
    { title: 'Представить расписание', responsibleRaw: 'Все кафедры' },
    { title: 'Годовая конференция', startsAt: '2026-11-22' }
  ];
  const { id: planId } = persistPlan(db, { workspaceId, documentVersionId: 'ver', result: {
    title: 'План университета', kind: 'organization', periodKind: 'calendar', periodKey: '2026', yearStart: 2026,
    items: rows.map((row, index) => ({ ...row, sourceItemKey: String(index), itemNo: String(index + 1),
      evidence: { locator: { line: index + 1 } } })),
    sourceRows: [...rows, { title: 'Проверка лабораторий' }].map(({ title }, index) =>
      ({ rawText: title, rowNumber: index + 1, role: index < 3 ? 'item' : 'context', sourceRowKey: String(index) }))
  } });
  const request = (method = 'GET', input, settings = {}) => planRelevance(db, workspaceId, planId, admin, method, input, settings);
  const addUnit = name => db.run(`INSERT INTO organizational_units(id, workspace_id, unit_kind, name, valid_from, created_at, updated_at)
    VALUES (?, ?, 'department', ?, '2000-01-01', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, name, workspaceId, name);
  return { db, workspaceId, planId, request, addUnit };
}

test('Отбор скрывает и возвращает события, задачи без срока и неразобранные строки без изменения исходника', t => {
  const { db, workspaceId: ws, planId, request } = fixture(t);
  const before = db.all('SELECT * FROM plan_items');
  const key = planGenerationInput(db, ws, planId).idempotencyKey;
  const [event, undated, , unlinked] = request().items;
  const calendar = () => listCalendarItems(db, ws, { from: '2026-11-01', to: '2026-11-30' }).map(item => item.id);
  const initial = calendar();
  assert.equal(initial.length, 2);
  const draft = createMonthlyPlan(db, ws, { month: '2026-11', idempotencyKey: 'triage', planItemIds: [event.id] }, admin);
  const changes = [event, undated, unlinked].map(({ id, revision }) => ({ id, revision, relevance: 'not_ours' }));
  const response = request('PATCH', { changes: [...changes, { id: 'unknown', relevance: 'ours' }] });
  assert.deepEqual(response.stale, ['unknown']);
  assert.equal(workingPlan(db, ws, planId).items.length, 1);
  assert.equal(listPlans(db, ws)[0].item_count, 1);
  assert.equal(listPlanEvents(db, ws, admin, { month: '2026-11', includeUndated: true }).items.length, 1);
  assert.equal(listPlanSourceRows(db, ws, planId).summary.rows, 1);
  assert.equal(planGenerationInput(db, ws, planId).items.length, 1);
  assert.notEqual(planGenerationInput(db, ws, planId).idempotencyKey, key);
  assert.equal(getMonthlyPlan(db, ws, draft.id, admin).items[0].unavailable, true);
  assert.equal(calendar().length, 1);
  assert.equal(db.get("SELECT status FROM review_items WHERE issue_code='plan_items_without_date'").status, 'resolved');
  assert.throws(() => materializePlanSourceRow(db, ws, planId, unlinked.id, { tasks: [{ title: 'Нельзя' }] }),
    { code: 'plan_source_row_hidden' });
  const restored = request('PATCH', { changes: response.items.filter(row => row.relevance === 'not_ours')
    .map(({ id, revision }) => ({ id, revision, relevance: 'ours' })) });
  assert.deepEqual(restored.stale, []);
  assert.deepEqual(request('PATCH', { changes }).stale, changes.map(change => change.id));
  assert.equal(listPlanSourceRows(db, ws, planId).summary.rows, 4);
  assert.equal(getMonthlyPlan(db, ws, draft.id, admin).items[0].effective.title, event.title);
  assert.equal(db.get("SELECT status FROM review_items WHERE issue_code='plan_items_without_date'").status, 'open');
  assert.deepEqual(db.all('SELECT * FROM plan_items'), before);
  assert.equal(planGenerationInput(db, ws, planId).idempotencyKey, key);
  assert.deepEqual(calendar(), initial);
  assert.equal(db.get("SELECT count(*) AS n FROM audit_log WHERE action='plan.relevance_changed'").n, 6);
});

test('Автоотбор учитывает подразделение и не заменяет решение оператора, архив и права действуют на API', t => {
  const { db, workspaceId: ws, planId, request, addUnit } = fixture(t);
  addUnit('Кафедра метеорологии');
  enqueuePlanRelevance(db, { workspaceId: ws, planId });
  enqueuePlanRelevance(db, { workspaceId: ws, planId });
  const initial = request();
  assert.equal(initial.department, 'Кафедра метеорологии');
  assert.equal(initial.generation, 1);
  assert.equal(initial.items[0].relevance, null);
  assert.equal(initial.items[1].advice.method, 'rules');
  addUnit('Кафедра физики');
  const run = request('POST', { department: initial.department, generation: 1 });
  assert.equal(run.items[0].relevance, 'not_ours');
  assert.equal(run.items[0].advice.quote, 'Кафедра физики');
  request('PATCH', { changes: [{ ...run.items[0], relevance: 'ours' }] });
  assert.equal(request('POST', { department: initial.department, generation: 2 }).items[0].relevance, 'ours');
  assert.throws(() => request('POST', { department: '', generation: 2 }), { code: 'plan_relevance_changed' });
  assert.throws(() => planRelevance(db, ws, planId, { ...admin, enabled: true, role: 'staff', personId: 'other-staff' }, 'GET'),
    { code: 'plan_access_forbidden' });
  db.run("UPDATE documents SET lifecycle_status='archived'");
  assert.equal(listPlans(db, ws).length, 0);
  assert.equal(listPlanEvents(db, ws, admin, {}).items.length, 0);
  assert.throws(() => request(), { code: 'plan_relevance_unavailable' });
  db.run("UPDATE plans SET status='deleted'");
  assert.equal(listPlans(db, ws, { status: 'deleted' }).length, 1);
  assert.equal(listPlans(db, ws, { status: 'all' }).length, 1);
  assert.equal(workingPlan(db, ws, planId).items.length, 3);
});

test('Локальный ИИ обходит все неоднозначные строки, не скрывает по догадке и не меняет ручные решения', async t => {
  const { db, workspaceId, planId, request } = fixture(t);
  enqueuePlanRelevance(db, { workspaceId, planId, config });
  const pending = request().items.filter(item => item.advice.method === 'pending');
  assert.equal(pending.length, 3);
  const ids = [];
  const fetchImpl = async (url, options) => {
    const data = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    ids.push(...data.candidates.map(item => item.planItemId));
    const items = data.candidates.map(item => ({
      planItemId: item.planItemId, relevance: 'other', reason: 'Не указана наша кафедра.',
      quote: item.planItemId === pending[2].id ? 'Выдуманная цитата' : item.title, segmentId: 'item:title', fields: []
    }));
    request('PATCH', { changes: [{ ...pending[1], relevance: 'ours' }] });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ items }) } }] });
  };
  for (const job of db.all("SELECT * FROM jobs WHERE kind='classify_plan'")) {
    await processPlanRelevanceJob(db, job, config, { fetchImpl });
  }
  assert.deepEqual(ids, pending.map(item => item.id));
  const result = request().items;
  assert.equal(result[0].advice.method, 'llm');
  assert.equal(result[0].advice.relevance, 'other');
  assert.equal(result[0].relevance, null);
  assert.equal(result[2].relevance, 'ours');
  assert.equal(result[2].advice.method, 'manual');
  assert.equal(result[3].advice.method, 'failed');
  assert.equal(listPlans(db, workspaceId)[0].item_count, 3);
});


test('Связанное поручение не скрывается автоматически, ручной отбор сохраняет исполнение и идентификатор', t => {
  const { db, workspaceId: ws, planId, request, addUnit } = fixture(t);
  addUnit('Кафедра метеорологии');
  addUnit('Кафедра физики');
  const id = request().items[0].id;
  setPlanItemExecution(db, ws, id, { executionMode: 'open' });
  const before = listAssignments(db, ws)[0];
  const sorted = request('POST', { department: 'Кафедра метеорологии', generation: 0 });
  assert.equal(sorted.items[0].relevance, null);
  const hidden = request('PATCH', { changes: [{ ...sorted.items[0], relevance: 'not_ours' }] });
  assert.equal(listAssignments(db, ws).length, 0);
  assert.equal(db.get('SELECT status FROM assignments WHERE id = ?', before.id).status, before.status);
  assert.equal(db.get('SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id = ?', id).assignment_id, before.id);
  request('PATCH', { changes: [{ ...hidden.items[0], relevance: 'ours' }] });
  assert.deepEqual(listAssignments(db, ws)[0], before);
});

test('Ошибка одной группы ИИ не останавливает очередь, устаревший ответ не заменяет новый отбор', async t => {
  const { db, workspaceId, planId, request } = fixture(t);
  persistPlanSourceRows(db, planId, Array.from({ length: 12 }, (_, n) => ({
    sourceRowKey: `extra:${n}`, rowNumber: n + 5, rawText: `Заседание совета ${n}`, role: 'context'
  })));
  enqueuePlanRelevance(db, { workspaceId, planId, config });
  const jobs = db.all("SELECT * FROM jobs WHERE kind='classify_plan' ORDER BY rowid");
  assert.ok(jobs.length >= 3);
  const pending = request().items.filter(item => item.advice?.method === 'pending');
  const visited = [];
  const fetchImpl = async (url, options) => {
    const { candidates } = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    const first = !visited.length;
    visited.push(...candidates.map(item => item.planItemId));
    if (first) return new Response('', { status: 503 });
    const items = candidates.map(item => ({
      planItemId: item.planItemId, relevance: 'review', reason: 'Проверить участников',
      quote: item.title, segmentId: 'item:title', fields: []
    }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ items }) } }] });
  };
  for (const job of jobs) await processPlanRelevanceJob(db, job, config, { fetchImpl });
  assert.deepEqual(visited, pending.map(item => item.id));
  const result = request().items;
  assert.ok(result.some(item => item.advice.method === 'llm'));
  assert.ok(result.some(item => item.advice.method === 'failed'));
  assert.ok(result.every(item => item.advice.method !== 'pending' && item.relevance !== 'not_ours'));
  request('POST', { department: 'Кафедра физики', generation: 1 }, config);
  const retry = db.get("SELECT * FROM jobs WHERE kind='classify_plan' ORDER BY rowid DESC LIMIT 1");
  await processPlanRelevanceJob(db, retry, config, { fetchImpl: async (...args) => {
    request('POST', { department: 'Кафедра оптики', generation: 2 });
    return fetchImpl(...args);
  } });
  assert.ok(request().items.every(item => ['rules', 'disabled'].includes(item.advice.method)));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import {
  createProjectMemoryEntry,
  deleteProjectMemoryEntry,
  getProjectMemory,
  injectProjectMemory,
  resetAutoEntry,
  selectMemoryForTask,
  syncProjectMemory,
  syncProjectMemoryIfStale,
  updateProjectMemoryEntry,
  updateProjectMemoryProfile
} from '../packages/ai/src/project-memory.mjs';
import { chatWithAssistant } from '../packages/ai/src/assistant-chat.mjs';
import { createAssistantEngine } from '../packages/ai/src/assistant-tasks.mjs';
import { PLAN_TASK, preparePlanTask } from '../packages/ai/src/plan-task.mjs';
import { SELECTION_TASK, prepareSelectionTask } from '../packages/ai/src/plan-selection-task.mjs';
import { DIRECTIVE_TASK, prepareDirectiveTask } from '../packages/ai/src/directive-task.mjs';
import { DOCUMENT_TASK, analyzeDocumentChunk, documentChunk } from '../packages/ai/src/document-task.mjs';
import { suggestOcrCorrections } from '../packages/ai/src/ocr-corrections.mjs';
import { suggestAcademicLayout } from '../packages/ai/src/academic-layout.mjs';
import { suggestDirectivePoint } from '../packages/ai/src/directive-point.mjs';
import { createProjectMemoryRouter } from '../apps/api/src/project-memory-router.mjs';
import { sendError } from '../apps/api/src/http-utils.mjs';

async function setupDb(t, prefix = 'pm-test-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new Database(join(root, 'test.sqlite3'), { migrationsDir: resolve('migrations') });
  t.after(() => db.close());
  const ws = ensureDefaultWorkspace(db).id;
  return { root, db, ws };
}

function seedDepartmentActivity(db, root, ws) {
  const now = new Date().toISOString();
  const { versionId: vPlan } = registerDocument(db, {
    workspaceId: ws, title: 'Годовой план', originalName: 'plan.txt',
    detectedFormat: 'text', mediaType: 'text/plain',
    blob: { sha256: '1'.repeat(64), sizeBytes: 10, storagePath: join(root, 'plan.txt') }
  });
  const { versionId: vDir } = registerDocument(db, {
    workspaceId: ws, title: 'Приказ № 15', originalName: 'order.txt',
    detectedFormat: 'text', mediaType: 'text/plain',
    blob: { sha256: '2'.repeat(64), sizeBytes: 10, storagePath: join(root, 'order.txt') }
  });
  const { versionId: vMeet } = registerDocument(db, {
    workspaceId: ws, title: 'Протокол № 4', originalName: 'meet.txt',
    detectedFormat: 'text', mediaType: 'text/plain',
    blob: { sha256: '3'.repeat(64), sizeBytes: 10, storagePath: join(root, 'meet.txt') }
  });
  const { versionId: vAcad } = registerDocument(db, {
    workspaceId: ws, title: 'Ведомость 521', originalName: 'grades.csv',
    detectedFormat: 'text', mediaType: 'text/csv',
    blob: { sha256: '4'.repeat(64), sizeBytes: 10, storagePath: join(root, 'grades.csv') }
  });

  db.run(`
    INSERT INTO organizational_units(id, workspace_id, unit_kind, code, name, short_name, valid_from, status, created_at, updated_at)
    VALUES ('u1', ?, 'department', '52kaf', 'Кафедра авиационной метеорологии', 'Каф. 52', '2025-01-01', 'active', ?, ?)
  `, ws, now, now);
  db.run(`
    INSERT INTO people(id, workspace_id, display_name, normalized_name, position, status, created_at, updated_at)
    VALUES ('per1', ?, 'Иванов И.И.', 'иванов и и', 'Зав. кафедрой', 'active', ?, ?),
           ('per2', ?, 'Петрова А.С.', 'петрова а с', 'Доцент', 'active', ?, ?)
  `, ws, now, now, ws, now, now);
  db.run(`
    INSERT INTO person_appointments(id, workspace_id, person_id, unit_id, appointment_kind, valid_from, created_at, updated_at)
    VALUES ('ap1', ?, 'per1', 'u1', 'primary', '2025-01-01', ?, ?)
  `, ws, now, now);

  db.run(`
    INSERT INTO plans(id, workspace_id, source_document_version_id, origin_kind, plan_kind, title, status, created_at, updated_at)
    VALUES ('pl1', ?, ?, 'document', 'department', 'План работы кафедры', 'active', ?, ?)
  `, ws, vPlan, now, now);
  db.run(`
    INSERT INTO plan_items(id, plan_id, source_item_key, title, direction, status, created_at, updated_at)
    VALUES ('pi1', 'pl1', 'k1', 'Подготовка рабочей программы по синоптике', 'education', 'planned', ?, ?),
           ('pi2', 'pl1', 'k2', 'Научный семинар по климатическим рискам', 'science', 'completed', ?, ?),
           ('pi3', 'pl1', 'k3', 'Хозяйственная проверка аудиторий тыла', 'organizational', 'planned', ?, ?)
  `, now, now, now, now, now, now);
  db.run(`
    INSERT INTO plan_item_relevance(plan_item_id, department_relevance, advice_json)
    VALUES ('pi1', 'ours', '{"method":"manual"}'),
           ('pi3', 'not_ours', '{"method":"manual"}')
  `);

  db.run(`
    INSERT INTO directives(id, workspace_id, source_document_version_id, directive_kind, document_number, issued_at, title, direction, status, evidence_json, created_at, updated_at)
    VALUES ('dir1', ?, ?, 'order', '15', '2026-10-01', 'О проведении сессии', 'education', 'active', '{}', ?, ?)
  `, ws, vDir, now, now);
  db.run(`
    INSERT INTO assignments(id, workspace_id, directive_id, title, instruction_text, direction, status, directive_relevance, evidence_json, created_at, updated_at)
    VALUES ('as1', ?, 'dir1', 'Экзаменационные билеты по метеорологии', 'Утвердить билеты', 'education', 'open', 'ours', '{}', ?, ?),
           ('as2', ?, 'dir1', 'Проверка столовой тыла', 'Проверить столовую', 'organizational', 'open', 'not_ours', '{}', ?, ?)
  `, ws, now, now, ws, now, now);

  db.run(`
    INSERT INTO meetings(id, workspace_id, source_document_version_id, protocol_number, meeting_date, title, status, evidence_json, created_at, updated_at)
    VALUES ('m1', ?, ?, '4', '2026-10-15', 'Заседание кафедры', 'confirmed', '{}', ?, ?)
  `, ws, vMeet, now, now);
  db.run(`
    INSERT INTO agenda_items(id, meeting_id, item_no, title, evidence_json, created_at)
    VALUES ('ag1', 'm1', 1, 'Утверждение тем ВКР по прогнозу погоды', '{}', ?)
  `, now);
  db.run(`
    INSERT INTO decisions(id, agenda_item_id, text, status, evidence_json, created_at)
    VALUES ('dec1', 'ag1', 'Утвердить темы ВКР', 'proposed', '{}', ?)
  `, now);

  db.run(`
    INSERT INTO scientific_items(id, workspace_id, item_kind, title, venue, direction, lifecycle_status, evidence_json, created_at, updated_at)
    VALUES ('sc1', ?, 'article', 'Спутниковый мониторинг облачности', 'Вестник метеорологии', 'science', 'published', '{}', ?, ?)
  `, ws, now, now);

  db.run(`
    INSERT INTO academic_groups(id, workspace_id, code, normalized_code, name, created_at, updated_at)
    VALUES ('g1', ?, 'Г521', 'г521', 'Группа 521', ?, ?)
  `, ws, now, now);
  db.run(`
    INSERT INTO academic_disciplines(id, workspace_id, name, normalized_name, created_at, updated_at)
    VALUES ('d1', ?, 'Синоптическая метеорология', 'синоптическая метеорология', ?, ?)
  `, ws, now, now);
  db.run(`
    INSERT INTO academic_grade_imports(id, workspace_id, source_document_version_id, source_name, group_id, period_id,
      idempotency_key, request_hash, profile_hash, processing_status, is_current, profile_json, created_at, updated_at)
    SELECT 'imp1', ?, ?, 'grades.csv', 'g1', p.id, 'k1', 'r1', 'p1', 'completed', 1, '{}', ?, ?
    FROM (SELECT 'p1' AS id) p
  `, ws, vAcad, now, now); // academic_periods needed first; let's insert period cleanly below
}

test('syncProjectMemory derives identity/directions/activity deterministically and preserves admin overrides & muted entries', async (t) => {
  const { root, db, ws } = await setupDb(t, 'pm-sync-');
  const now = new Date().toISOString();
  db.run("INSERT INTO academic_periods(id, workspace_id, academic_year, semester, created_at) VALUES ('p1', ?, '2026/2027', 1, ?)", ws, now);
  seedDepartmentActivity(db, root, ws);

  const first = syncProjectMemory(db, ws, { reason: 'manual' });
  assert.equal(first.profile.projectName, 'Кафедра авиационной метеорологии');
  assert.equal(first.profile.projectCode, '52kaf');
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:identity:unit'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:direction:education'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:direction:science'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:activity:plans-relevance'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:activity:directives-relevance'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:activity:meetings'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:activity:science'));
  assert.ok(first.entries.some((e) => e.sourceFingerprint === 'auto:activity:academic'));

  // Idempotent repeat does not bump revision when nothing changed
  const second = syncProjectMemory(db, ws, { reason: 'auto' });
  assert.equal(second.memoryRevision, first.memoryRevision);
  assert.equal(second.memoryHash, first.memoryHash);

  // Admin edits an auto entry -> preserves original in evidence.autoExtracted and flips origin to 'admin'
  const scienceAuto = second.entries.find((e) => e.sourceFingerprint === 'auto:activity:science');
  const edited = updateProjectMemoryEntry(db, ws, scienceAuto.id, {
    revision: scienceAuto.revision,
    content: 'Публикации по спутниковому мониторингу учитывать только при наличии DOI.'
  });
  assert.equal(edited.entry.origin, 'admin');
  assert.equal(edited.entry.hasAutoSnapshot, true);
  assert.ok(edited.entry.evidence.autoExtracted.content.includes('Научных публикаций и работ: 1'));

  // Mute another auto entry
  const meetingsAuto = second.entries.find((e) => e.sourceFingerprint === 'auto:activity:meetings');
  const muted = updateProjectMemoryEntry(db, ws, meetingsAuto.id, { revision: meetingsAuto.revision, status: 'muted' });

  // Lock profile identity manually
  updateProjectMemoryProfile(db, ws, {
    revision: muted.memoryRevision,
    projectName: '52 кафедра (ручное название)',
    agentDirectives: 'Всегда проверять ссылку на учебную группу.'
  });

  // Add new scientific item & force sync -> admin entry & muted entry & locked identity must NOT be overwritten
  db.run(`
    INSERT INTO scientific_items(id, workspace_id, item_kind, title, venue, direction, lifecycle_status, evidence_json, created_at, updated_at)
    VALUES ('sc2', ?, 'article', 'Новая методика', 'Метеорология', 'science', 'published', '{}', ?, ?)
  `, ws, now, now);
  db.run(`
    INSERT INTO agenda_items(id, meeting_id, item_no, title, evidence_json, created_at)
    VALUES ('ag2', 'm1', 2, 'Новый вопрос', '{}', ?)
  `, now);

  const afterSync = syncProjectMemory(db, ws, { force: true, reason: 'manual' });
  assert.equal(afterSync.profile.projectName, '52 кафедра (ручное название)');
  assert.equal(afterSync.profile.identityLocked, true);
  const keptAdmin = afterSync.entries.find((e) => e.id === scienceAuto.id);
  assert.equal(keptAdmin.origin, 'admin');
  assert.equal(keptAdmin.content, 'Публикации по спутниковому мониторингу учитывать только при наличии DOI.');
  const keptMuted = afterSync.entries.find((e) => e.id === meetingsAuto.id);
  assert.equal(keptMuted.status, 'muted');

  // Resetting auto entry restores autoExtracted and makes it auto again
  const restored = resetAutoEntry(db, ws, scienceAuto.id, { revision: keptAdmin.revision });
  assert.equal(restored.entry.origin, 'auto');
  assert.ok(restored.entry.content.includes('Научных публикаций и работ: 1'));

  // Disabling autoSyncEnabled prevents syncProjectMemoryIfStale from running
  updateProjectMemoryProfile(db, ws, { revision: restored.memoryRevision, autoSyncEnabled: false });
  assert.equal(syncProjectMemoryIfStale(db, ws, { maxAgeMs: 0 }), null);
});

test('selectMemoryForTask scores by affinity/overlap, respects budget, and invalidates cache across AI modules', async (t) => {
  const { root, db, ws } = await setupDb(t, 'pm-select-');
  const now = new Date().toISOString();
  db.run("INSERT INTO academic_periods(id, workspace_id, academic_year, semester, created_at) VALUES ('p1', ?, '2026/2027', 1, ?)", ws, now);
  seedDepartmentActivity(db, root, ws);
  syncProjectMemory(db, ws);

  const pinnedRule = createProjectMemoryEntry(db, ws, {
    category: 'rule',
    directionKey: 'education',
    title: 'Синоптические ведомости',
    content: 'Дисциплина «Синоптическая метеорология» относится к 52 кафедре и группе Г521.',
    pinned: true
  });
  createProjectMemoryEntry(db, ws, {
    category: 'correction',
    directionKey: 'science',
    title: 'Коррекция по спутникам',
    content: 'Тематика спутникового мониторинга облачности всегда относится к НИР кафедры.',
    pinned: false
  });

  const memAcademic = selectMemoryForTask(db, ws, {
    taskId: 'academic-layout',
    query: 'Синоптическая метеорология Г521',
    direction: 'education',
    maxChars: 900
  });
  assert.ok(memAcademic.promptText.startsWith('<project_memory '));
  assert.ok(memAcademic.promptText.endsWith('</project_memory>'));
  assert.ok(memAcademic.promptText.length <= 900);
  assert.equal(memAcademic.selectedEntries[0].id, pinnedRule.entry.id);

  // injectProjectMemory preserves exact prompt when projectMemory is null/empty
  assert.equal(injectProjectMemory('BASE_PROMPT', null), 'BASE_PROMPT');
  assert.equal(injectProjectMemory('BASE_PROMPT', { promptText: '' }), 'BASE_PROMPT');
  assert.match(injectProjectMemory('BASE_PROMPT', memAcademic), /^BASE_PROMPT\n\n<project_memory /);

  // Verify prompt injection across AI modules (mock fetch)
  const requests = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const sys = body.messages[0].content;
    const user = body.messages[1].content;
    if (sys.includes('собеседник')) {
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Ответ чата' } }] }));
    }
    if (user.includes('"task":"table-extract"')) {
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ rows: [{ title: 'Тест' }], summary: 'Ок' }) } }]
      }));
    }
    if (sys.includes('исправь только ошибки') || sys.includes('Исправь только ошибки')) {
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ edits: [] }) } }] }));
    }
    if (sys.includes('структуру ведомости')) {
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ headerRow: 1, studentColumns: [1], gradeColumns: [2], mode: 'topics', disciplineCell: null }) } }]
      }));
    }
    if (sys.includes('пункта распоряжения')) {
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ relevance: 'ours', executor: null, controller: null, days: null }) } }]
      }));
    }
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ items: [] }) } }] }));
  };

  const cfg = { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8081', llmModel: 'local-model', llmContextSize: 8192 };

  // 1. chatWithAssistant
  await chatWithAssistant({
    body: { messages: [{ role: 'user', content: 'Кто мы?' }] },
    config: cfg,
    fetchImpl: mockFetch,
    projectMemory: memAcademic
  });
  assert.ok(requests.at(-1).messages[0].content.includes('<project_memory'));

  // 2. assistant-tasks cache invalidation on memoryHash change
  const engine = createAssistantEngine({ config: cfg, fetchImpl: mockFetch });
  const r1 = await engine.process({ task: 'table-extract', text: 'Подготовить отчёт', projectMemory: memAcademic });
  assert.equal(r1.cached, false);
  const r2 = await engine.process({ task: 'table-extract', text: 'Подготовить отчёт', projectMemory: memAcademic });
  assert.equal(r2.cached, true);

  updateProjectMemoryProfile(db, ws, { revision: memAcademic.memoryRevision, agentDirectives: 'Новое правило для таблиц' });
  const memUpdated = selectMemoryForTask(db, ws, { taskId: 'table-extract', text: 'Подготовить отчёт' });
  assert.notEqual(memUpdated.memoryHash, memAcademic.memoryHash);
  const r3 = await engine.process({ task: 'table-extract', text: 'Подготовить отчёт', projectMemory: memUpdated });
  assert.equal(r3.cached, false);
  assert.ok(r3.prompt.system.includes('Новое правило для таблиц'));

  // 3. plan-task, plan-selection-task, directive-task (baseline vs injected)
  const planRows = [{ sourceRowKey: 'r1', rawText: 'Семинар кафедры 15 ноября 2026 года' }];
  assert.equal(preparePlanTask(planRows, { kind: 'calendar', key: '2026' }).body.messages[0].content, PLAN_TASK.system);
  assert.ok(preparePlanTask(planRows, { kind: 'calendar', key: '2026' }, cfg, memUpdated).body.messages[0].content.includes('<project_memory'));

  const selCandidates = [{ planItemId: 'p1', source: { title: 'Семинар', plan_kind: 'organization' }, segments: [{ id: 's1', text: 'Семинар кафедры' }] }];
  assert.equal(prepareSelectionTask(selCandidates, { department: 'Каф. 52', month: '2026-11' }).body.messages[0].content, SELECTION_TASK.system);
  assert.ok(prepareSelectionTask(selCandidates, { department: 'Каф. 52', month: '2026-11' }, cfg, memUpdated).body.messages[0].content.includes('<project_memory'));

  assert.equal(prepareDirectiveTask('Приказ № 1 от 2026-10-01', {}).body.messages[0].content, DIRECTIVE_TASK.system);
  assert.ok(prepareDirectiveTask('Приказ № 1 от 2026-10-01', {}, cfg, memUpdated).body.messages[0].content.includes('<project_memory'));

  // 4. document-task
  const chunk = documentChunk('Приказ подготовить отчет по кафедре до 1 ноября.', 0, cfg, 1, memUpdated);
  assert.ok(chunk.text.length > 0);
  await analyzeDocumentChunk({ chunk, config: cfg, fetchImpl: mockFetch, projectMemory: memUpdated });
  assert.ok(requests.at(-1).messages[0].content.startsWith(DOCUMENT_TASK.system));
  assert.ok(requests.at(-1).messages[0].content.includes('<project_memory'));

  // 5. ocr-corrections, academic-layout, directive-point
  await suggestOcrCorrections({
    rows: [{ line: 1, text: 'п0дготовить отчет', candidates: [{ before: 'п0дготовить', start: 0, end: 11 }] }],
    config: cfg, fetchImpl: mockFetch, projectMemory: memUpdated
  });
  assert.ok(requests.at(-1).messages[0].content.includes('<project_memory'));

  const table = { rows: new Map([[1, new Map([[1, { column: 1, cell: 'A1', text: 'ФИО' }], [2, { column: 2, cell: 'B1', text: 'Оценка' }]])]]) };
  await suggestAcademicLayout(table, { headerRow: 1, firstDataRow: 2 }, cfg, memUpdated);
  assert.ok(requests.at(-1).messages[0].content.includes('<project_memory'));

  await suggestDirectivePoint({
    point: { text: 'Провести занятие', direction: 'education' },
    config: cfg, fetchImpl: mockFetch, projectMemory: memUpdated
  });
  assert.ok(requests.at(-1).messages[0].content.includes('<project_memory'));
});

test('project-memory API router enforces auth/ACL and supports full CRUD, sync, and context preview', async (t) => {
  const { db, ws } = await setupDb(t, 'pm-api-');
  const router = createProjectMemoryRouter({ database: db, config: { authEnabled: true } });

  let currentAuth = { enabled: true, authenticated: true, role: 'staff', workspaceId: ws, personId: null, user: { username: 'staff1' } };
  const server = createServer(async (req, res) => {
    req.auth = currentAuth;
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      const handled = await router(req, res, url);
      if (!handled && !res.headersSent) { res.writeHead(404); res.end('{}'); }
    } catch (error) {
      sendError(res, error, 'req-test');
    }
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => { server.closeAllConnections(); return new Promise((resolveClose) => server.close(resolveClose)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Staff can read and preview, cannot edit
  const staffGet = await fetch(`${baseUrl}/api/project-memory`);
  assert.equal(staffGet.status, 200);
  const staffBody = await staffGet.json();
  assert.equal(staffBody.canEdit, false);

  const staffPut = await fetch(`${baseUrl}/api/project-memory/profile`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectName: 'Hack' })
  });
  assert.equal(staffPut.status, 403);

  const staffPost = await fetch(`${baseUrl}/api/project-memory/entries`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ category: 'rule', title: 'R', content: 'C' })
  });
  assert.equal(staffPost.status, 403);

  // Admin can update profile, create/patch/delete entries, sync, and preview
  currentAuth = { enabled: true, authenticated: true, role: 'admin', workspaceId: ws, personId: null, user: { username: 'admin1' } };
  const adminGet = await fetch(`${baseUrl}/api/project-memory`);
  const initial = await adminGet.json();
  assert.equal(initial.canEdit, true);

  const putRes = await fetch(`${baseUrl}/api/project-memory/profile`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      revision: initial.profile.revision,
      projectName: 'Кафедра 52',
      projectCode: 'K52',
      agentDirectives: 'Отвечать кратко и точно'
    })
  });
  assert.equal(putRes.status, 200);
  const updated = await putRes.json();
  assert.equal(updated.profile.projectName, 'Кафедра 52');

  // Stale revision conflict -> 409
  const conflictRes = await fetch(`${baseUrl}/api/project-memory/profile`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: initial.profile.revision, projectName: 'Old' })
  });
  assert.equal(conflictRes.status, 409);

  const createRes = await fetch(`${baseUrl}/api/project-memory/entries`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ category: 'rule', directionKey: 'science', title: 'ВАК', content: 'Проверять индекс ВАК', pinned: true })
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  const patchRes = await fetch(`${baseUrl}/api/project-memory/entries/${created.entry.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: created.entry.revision, content: 'Проверять ВАК и РИНЦ' })
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.entry.content, 'Проверять ВАК и РИНЦ');

  const previewRes = await fetch(`${baseUrl}/api/project-memory/preview-context`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: 'report-synthesis', query: 'статья РИНЦ', direction: 'science' })
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.ok(preview.promptText.includes('Кафедра 52'));
  assert.ok(preview.promptText.includes('Проверять ВАК и РИНЦ'));

  const syncRes = await fetch(`${baseUrl}/api/project-memory/sync`, { method: 'POST' });
  assert.equal(syncRes.status, 200);

  const delRes = await fetch(`${baseUrl}/api/project-memory/entries/${created.entry.id}`, {
    method: 'DELETE', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: patched.entry.revision })
  });
  assert.equal(delRes.status, 200);
  assert.equal(getProjectMemory(db, ws).entries.some((e) => e.id === created.entry.id), false);
});

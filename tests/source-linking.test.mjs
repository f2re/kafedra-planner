import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import {
  getDocumentFragment,
  replaceDocumentBlocks,
  resolveEvidenceBlocks
} from '../packages/storage/src/document-structure.mjs';
import { formatLocatorLabel } from '../packages/storage/src/source-links.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { ensureObjectPolicy, setObjectAccess } from '../packages/access-control/src/service.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';

function insertBlobAndDocument(db, { workspaceId, docId, versionId, title, originalName, format, extractedText = '', shaSuffix = '1' }) {
  const now = '2026-09-01T08:00:00.000Z';
  const sha = `${docId}-${shaSuffix}`.padEnd(64, '0').slice(0, 64);
  db.run(
    `INSERT OR IGNORE INTO file_blobs(sha256, size_bytes, media_type, storage_path, created_at) VALUES (?, ?, 'text/plain', ?, ?)`,
    sha, Buffer.byteLength(extractedText || title), `/tmp/${sha}.bin`, now
  );
  db.run(`
    INSERT INTO documents(id, workspace_id, title, document_type, status, current_version_id, lifecycle_status, created_at, updated_at)
    VALUES (?, ?, ?, 'unknown', 'processed', ?, 'active', ?, ?)
  `, docId, workspaceId, title, versionId, now, now);
  db.run(`
    INSERT INTO document_versions(id, document_id, version_no, blob_sha256, original_name, media_type, detected_format, processing_status, extracted_text, uploaded_at)
    VALUES (?, ?, 1, ?, ?, 'text/plain', ?, 'processed', ?, ?)
  `, versionId, docId, sha, originalName, format, extractedText, now);
}

test('resolveEvidenceBlocks точно находит блоки DOCX таблицы, DOCX абзаца, XLSX ячейки, PDF bbox и текстовых строк', () => {
  const blocks = [
    {
      id: 'b-p1',
      type: 'paragraph',
      text: 'Утверждаю план кафедры на 2026 год.',
      locator: { kind: 'docx_paragraph', paragraph: 1 },
      metadata: { textLineStart: 1, textLineEnd: 1 }
    },
    {
      id: 'b-t1-r1-c1',
      type: 'table_cell',
      text: '№',
      locator: { kind: 'docx_table_cell', table: 1, row: 1, column: 1 },
      metadata: { table: 1, row: 1, column: 1, textLineStart: 2, textLineEnd: 2 }
    },
    {
      id: 'b-t1-r1-c2',
      type: 'table_cell',
      text: 'Мероприятие',
      locator: { kind: 'docx_table_cell', table: 1, row: 1, column: 2 },
      metadata: { table: 1, row: 1, column: 2, textLineStart: 3, textLineEnd: 3 }
    },
    {
      id: 'b-t1-r4-c1',
      type: 'table_cell',
      text: '3',
      locator: { kind: 'docx_table_cell', table: 1, row: 4, column: 1 },
      metadata: { table: 1, row: 4, column: 1, textLineStart: 4, textLineEnd: 4 }
    },
    {
      id: 'b-t1-r4-c2',
      type: 'table_cell',
      text: 'Подготовить отчёт по НИР',
      locator: { kind: 'docx_table_cell', table: 1, row: 4, column: 2 },
      metadata: { table: 1, row: 4, column: 2, textLineStart: 5, textLineEnd: 5 }
    },
    {
      id: 'b-xlsx-b4',
      type: 'spreadsheet_cell',
      text: 'Сдать ведомость по практике',
      locator: { kind: 'xlsx_cell', sheet: 'План', cell: 'B4' },
      metadata: { sheet: 'План', row: 4, column: 'B', cell: 'B4', textLineStart: 6, textLineEnd: 6 }
    },
    {
      id: 'b-pdf-p2-l14',
      type: 'pdf_line',
      text: '2. Провести заседание методической комиссии до 15.10.2026.',
      locator: { kind: 'pdf_bbox', page: 2, line: 14 },
      metadata: { page: 2, line: 14, textLineStart: 7, textLineEnd: 8 }
    },
    {
      id: 'b-text-l12',
      type: 'line',
      text: 'Контроль за исполнением возложить на Иванова И.И.',
      locator: { kind: 'text_line', line: 12 },
      metadata: { textLineStart: 12, textLineEnd: 14 }
    }
  ];

  assert.deepEqual(resolveEvidenceBlocks({ locator: { blockId: 'b-p1' } }, blocks), ['b-p1']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { kind: 'docx_table_cell', table: 1, row: 4, column: 2 } }, blocks), ['b-t1-r4-c2']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { kind: 'docx_table_cell', table: 1, row: 4 } }, blocks), ['b-t1-r4-c1', 'b-t1-r4-c2']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { kind: 'docx_paragraph', paragraph: 1 } }, blocks), ['b-p1']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { kind: 'xlsx_cell', sheet: 'План', cell: 'B4' } }, blocks), ['b-xlsx-b4']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { kind: 'pdf_bbox', page: 2, line: 14 } }, blocks), ['b-pdf-p2-l14']);
  assert.deepEqual(resolveEvidenceBlocks({ locator: { startLine: 12, endLine: 13 } }, blocks), ['b-text-l12']);
  assert.deepEqual(resolveEvidenceBlocks({ rawExcerpt: 'методической комиссии до 15.10.2026' }, blocks), ['b-pdf-p2-l14']);

  assert.equal(formatLocatorLabel({ page: 2, line: 14 }), 'стр. 2, строка 14');
  assert.equal(formatLocatorLabel({ table: 1, row: 4 }), 'таблица 1, строка 4');
  assert.equal(formatLocatorLabel({ sheet: 'План', cell: 'B4' }), 'лист «План», ячейка B4');
  assert.equal(formatLocatorLabel({ paragraph: 7 }), 'абзац 7');
  assert.equal(formatLocatorLabel({ startLine: 12, endLine: 16 }), 'строки 12–16');
});

test('getDocumentFragment возвращает только целевые контекстные блоки, а не весь 100-блочный документ', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-fragment-'));
  const db = new Database(join(root, 'test.sqlite3'), { migrationsDir: resolve('migrations') });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const ws = ensureDefaultWorkspace(db).id;

  // 1) 100-block document across pages
  insertBlobAndDocument(db, {
    workspaceId: ws,
    docId: 'doc-100',
    versionId: 'ver-100',
    title: 'Большой документ',
    originalName: 'big.pdf',
    format: 'pdf',
    extractedText: Array.from({ length: 100 }, (_, i) => `Строка ${i + 1}`).join('\n')
  });
  const manyBlocks = Array.from({ length: 100 }, (_, i) => {
    const page = Math.floor(i / 25) + 1;
    const line = (i % 25) + 1;
    return {
      type: 'pdf_line',
      text: `Фрагмент документа #${i + 1}`,
      locator: { kind: 'pdf_bbox', page, line },
      metadata: { page, line }
    };
  });
  replaceDocumentBlocks(db, { documentVersionId: 'ver-100', blocks: manyBlocks, extractor: 'test', version: '1' });

  const frag = getDocumentFragment(db, ws, 'doc-100', { page: 3, line: 10 });
  assert.ok(frag);
  assert.equal(frag.totalBlocks, 100);
  assert.equal(frag.focusPage, 3);
  assert.equal(frag.matchedBlockIds.length, 1);
  assert.equal(frag.contextBlocks.length, 5); // matched +/- 2
  assert.equal(frag.locatorLabel, 'стр. 3, строка 10');
  assert.equal(frag.contextBlocks[2].text, 'Фрагмент документа #60');

  // 2) Table document: header row + matched row +/- 1 neighbor row
  insertBlobAndDocument(db, {
    workspaceId: ws,
    docId: 'doc-table',
    versionId: 'ver-table',
    title: 'Табличный план',
    originalName: 'plan.docx',
    format: 'docx'
  });
  const tableBlocks = [];
  for (let r = 1; r <= 20; r += 1) {
    tableBlocks.push({
      type: 'table_cell',
      text: r === 1 ? '№' : String(r - 1),
      locator: { kind: 'docx_table_cell', table: 1, row: r, column: 1 },
      metadata: { table: 1, row: r, column: 1 }
    });
    tableBlocks.push({
      type: 'table_cell',
      text: r === 1 ? 'Мероприятие' : `Задача строки ${r}`,
      locator: { kind: 'docx_table_cell', table: 1, row: r, column: 2 },
      metadata: { table: 1, row: r, column: 2 }
    });
  }
  replaceDocumentBlocks(db, { documentVersionId: 'ver-table', blocks: tableBlocks, extractor: 'test', version: '1' });

  const tableFrag = getDocumentFragment(db, ws, 'doc-table', { locator: { kind: 'docx_table_cell', table: 1, row: 12 } });
  assert.equal(tableFrag.totalBlocks, 40);
  assert.equal(tableFrag.row, 12);
  assert.equal(tableFrag.matchedBlockIds.length, 2);
  const rowsReturned = [...new Set(tableFrag.contextBlocks.map((b) => b.locator.row))];
  assert.deepEqual(rowsReturned, [1, 11, 12, 13]);

  // 3) Fallback to extracted_text lines when no document_blocks exist
  insertBlobAndDocument(db, {
    workspaceId: ws,
    docId: 'doc-text-only',
    versionId: 'ver-text-only',
    title: 'Текстовый приказ',
    originalName: 'order.txt',
    format: 'txt',
    extractedText: Array.from({ length: 30 }, (_, i) => `Пункт ${i + 1}: текст поручения`).join('\n')
  });
  const textFrag = getDocumentFragment(db, ws, 'doc-text-only', { startLine: 15, endLine: 16 });
  assert.equal(textFrag.totalBlocks, 30);
  assert.equal(textFrag.lineStart, 15);
  assert.equal(textFrag.lineEnd, 16);
  assert.equal(textFrag.matchedBlockIds.length, 2);
  assert.ok(textFrag.contextBlocks.length <= 6);
  assert.equal(textFrag.locatorLabel, 'строки 15–16');
});

test('HTTP API: /api/documents/:id/fragment с ACL и source_ref во всех доменах (включая plan_item_assignments)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-source-links-api-'));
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
    const password = 'SourceLinksTest2026!';
    const person = createPerson(db, workspaceId, { displayName: username });
    createAuthAccount(db, workspaceId, { username, password, personId: person.id, role });
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    return {
      personId: person.id,
      headers: {
        cookie: response.headers.get('set-cookie').split(';')[0],
        'x-csrf-token': body.csrfToken
      }
    };
  }

  const owner = await login('owner-user', 'admin');
  const executor = await login('executor-user', 'staff');
  const outsider = await login('outsider-user', 'staff');

  const now = '2026-09-01T09:00:00.000Z';

  // Register real document via storage
  const blobPath = join(root, 'plan.txt');
  const docText = 'Заголовок плана\n1. Подготовить учебный график\n2. Провести семинар';
  await writeFile(blobPath, docText);
  const planDoc = registerDocument(db, {
    workspaceId,
    title: 'План кафедры на 2026/27',
    originalName: 'plan.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    detectedFormat: 'docx',
    blob: { sha256: 'b'.repeat(64), sizeBytes: Buffer.byteLength(docText), storagePath: blobPath }
  });
  db.run("UPDATE document_versions SET processing_status = 'processed', extracted_text = ? WHERE id = ?", docText, planDoc.versionId);
  replaceDocumentBlocks(db, {
    documentVersionId: planDoc.versionId,
    blocks: [
      { type: 'table_cell', text: '№', locator: { kind: 'docx_table_cell', table: 1, row: 1, column: 1 }, metadata: { table: 1, row: 1, column: 1 } },
      { type: 'table_cell', text: 'Мероприятие', locator: { kind: 'docx_table_cell', table: 1, row: 1, column: 2 }, metadata: { table: 1, row: 1, column: 2 } },
      { type: 'table_cell', text: '1', locator: { kind: 'docx_table_cell', table: 1, row: 2, column: 1 }, metadata: { table: 1, row: 2, column: 1 } },
      { type: 'table_cell', text: 'Подготовить учебный график', locator: { kind: 'docx_table_cell', table: 1, row: 2, column: 2 }, metadata: { table: 1, row: 2, column: 2 } },
      { type: 'table_cell', text: '2', locator: { kind: 'docx_table_cell', table: 1, row: 3, column: 1 }, metadata: { table: 1, row: 3, column: 1 } },
      { type: 'table_cell', text: 'Провести семинар', locator: { kind: 'docx_table_cell', table: 1, row: 3, column: 2 }, metadata: { table: 1, row: 3, column: 2 } }
    ],
    extractor: 'test',
    version: '1'
  });
  ensureObjectPolicy(db, {
    workspaceId,
    objectKind: 'document',
    objectId: planDoc.documentId,
    ownerPersonId: owner.personId,
    accessScope: 'restricted'
  });

  // 1) ACL check on GET /api/documents/:id/fragment
  const deniedFrag = await fetch(`${base}/api/documents/${planDoc.documentId}/fragment?table=1&row=2`, {
    headers: outsider.headers
  });
  assert.equal(deniedFrag.status, 403);

  setObjectAccess(db, workspaceId, 'document', planDoc.documentId, {
    ownerPersonId: owner.personId,
    accessScope: 'restricted',
    grants: [{ personId: executor.personId, role: 'reader' }]
  }, owner.personId);

  const allowedFrag = await fetch(`${base}/api/documents/${planDoc.documentId}/fragment?table=1&row=2`, {
    headers: executor.headers
  });
  assert.equal(allowedFrag.status, 200);
  const fragBody = await allowedFrag.json();
  assert.equal(fragBody.locatorLabel, 'таблица 1, строка 2');
  assert.equal(fragBody.matchedBlockIds.length, 2);

  // 2) Plan + plan_item + plan_source_rows + plan-linked assignment + calendar_item
  db.run(`
    INSERT INTO plans(id, workspace_id, source_document_version_id, origin_kind, plan_kind, period_kind, period_key, title, status, confidence, evidence_json, created_at, updated_at)
    VALUES ('plan-1', ?, ?, 'document', 'department', 'academic', '2026/27', 'План кафедры', 'active', 0.9, '{}', ?, ?)
  `, workspaceId, planDoc.versionId, now, now);

  db.run(`
    INSERT INTO plan_items(id, plan_id, source_item_key, origin_kind, execution_mode, item_no, title, starts_at, due_date, direction, status, confidence, evidence_json, created_at, updated_at)
    VALUES ('pitem-1', 'plan-1', 'table:1:row:2', 'extracted', 'assigned', '1', 'Подготовить учебный график', '2026-09-15', '2026-09-20', 'education', 'planned', 0.95, ?, ?, ?)
  `, JSON.stringify({ locator: { kind: 'docx_table_cell', table: 1, row: 2, column: 2 }, fields: { title: { raw: 'Подготовить учебный график' } } }), now, now);

  db.run(`
    INSERT INTO plan_source_rows(id, plan_id, source_row_key, group_kind, group_name, row_number, row_role, raw_text, cells_json, locator_json, suggestion_json, unmapped_json, confidence, created_at, updated_at)
    VALUES ('psrow-1', 'plan-1', 'table:1:row:2', 'table', '1', 2, 'item', '1 | Подготовить учебный график', '[]', ?, '{}', '[]', 0.95, ?, ?)
  `, JSON.stringify({ kind: 'docx_table_cell', table: 1, row: 2 }), now, now);

  // Plan-linked assignment WITHOUT directive_id
  db.run(`
    INSERT INTO assignments(id, workspace_id, directive_id, title, instruction_text, due_date, direction, status, confidence, evidence_json, created_at, updated_at)
    VALUES ('assign-plan-1', ?, NULL, 'Подготовить учебный график', 'Подготовить учебный график к 20.09', '2026-09-20', 'education', 'open', 0.9, ?, ?, ?)
  `, workspaceId, JSON.stringify({ planId: 'plan-1', planItemId: 'pitem-1', locator: { kind: 'docx_table_cell', table: 1, row: 2 } }), now, now);
  db.run(`
    INSERT INTO assignment_executors(assignment_id, person_id, executor_raw, role, created_at)
    VALUES ('assign-plan-1', ?, 'executor-user', 'executor', ?)
  `, executor.personId, now);
  db.run(`
    INSERT INTO plan_item_assignments(plan_item_id, assignment_id, execution_mode, created_at, updated_at)
    VALUES ('pitem-1', 'assign-plan-1', 'assigned', ?, ?)
  `, now, now);

  db.run(`
    INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, all_day, category, importance, status, item_kind, origin_kind, origin_id, origin_label, origin_document_id, created_at, updated_at)
    VALUES ('cal-plan-1', ?, 'plan_item', 'pitem-1', 'Подготовить учебный график', '2026-09-15', 1, 'education', 'normal', 'confirmed', 'event', 'plan', 'plan-1', 'План кафедры', ?, ?, ?)
  `, workspaceId, planDoc.documentId, now, now);

  db.run(`
    INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, all_day, category, importance, status, item_kind, created_at, updated_at)
    VALUES ('cal-assign-plan-1', ?, 'assignment', 'assign-plan-1', 'Срок: Подготовить учебный график', '2026-09-20', 1, 'education', 'normal', 'open', 'task', ?, ?)
  `, workspaceId, now, now);

  // Directive + directive assignment + directive calendar_item
  const dirText = 'Приказ № 12-к\nПРИКАЗЫВАЮ:\n1. Проверить готовность лаборатории до 25.09.2026';
  const dirPath = join(root, 'directive.txt');
  await writeFile(dirPath, dirText);
  const dirDoc = registerDocument(db, {
    workspaceId,
    title: 'Приказ № 12-к',
    originalName: 'directive.txt',
    mediaType: 'text/plain',
    detectedFormat: 'text',
    blob: { sha256: 'c'.repeat(64), sizeBytes: Buffer.byteLength(dirText), storagePath: dirPath }
  });
  db.run("UPDATE document_versions SET processing_status = 'processed', extracted_text = ? WHERE id = ?", dirText, dirDoc.versionId);
  ensureObjectPolicy(db, {
    workspaceId,
    objectKind: 'document',
    objectId: dirDoc.documentId,
    ownerPersonId: owner.personId,
    accessScope: 'workspace'
  });
  db.run(`
    INSERT INTO directives(id, workspace_id, source_document_version_id, directive_kind, document_number, issued_at, title, direction, status, confidence, evidence_json, created_at, updated_at)
    VALUES ('dir-1', ?, ?, 'order', '12-к', '2026-09-01', 'Приказ № 12-к', 'organizational', 'active', 0.95, '{}', ?, ?)
  `, workspaceId, dirDoc.versionId, now, now);
  db.run(`
    INSERT INTO assignments(id, workspace_id, directive_id, source_item_no, title, instruction_text, due_date, direction, status, confidence, evidence_json, created_at, updated_at)
    VALUES ('assign-dir-1', ?, 'dir-1', '1', 'Проверить готовность лаборатории', '1. Проверить готовность лаборатории до 25.09.2026', '2026-09-25', 'organizational', 'open', 0.95, ?, ?, ?)
  `, workspaceId, JSON.stringify({ locator: { startLine: 3, endLine: 3 }, raw: '1. Проверить готовность лаборатории до 25.09.2026' }), now, now);
  db.run(`
    INSERT INTO assignment_executors(assignment_id, person_id, executor_raw, role, created_at)
    VALUES ('assign-dir-1', ?, 'executor-user', 'executor', ?)
  `, executor.personId, now);

  // Verify GET /api/plans/:id
  const planRes = await fetch(`${base}/api/plans/plan-1`, { headers: owner.headers });
  assert.equal(planRes.status, 200);
  const planBody = await planRes.json();
  assert.equal(planBody.items[0].source_ref.documentId, planDoc.documentId);
  assert.equal(planBody.items[0].source_ref.locatorLabel, 'таблица 1, строка 2');
  assert.equal(planBody.source_rows[0].source_ref.documentId, planDoc.documentId);
  assert.equal(planBody.source_rows[0].source_ref.locatorLabel, 'таблица 1, строка 2');

  // Verify GET /api/assignments (includes plan-linked assignment without directive_id!)
  const assignRes = await fetch(`${base}/api/assignments`, { headers: executor.headers });
  assert.equal(assignRes.status, 200);
  const assignList = (await assignRes.json()).items;
  const planLinked = assignList.find((a) => a.id === 'assign-plan-1');
  const dirLinked = assignList.find((a) => a.id === 'assign-dir-1');
  assert.ok(planLinked, 'plan-linked assignment returned');
  assert.equal(planLinked.source_document_id, planDoc.documentId);
  assert.equal(planLinked.source_ref.documentId, planDoc.documentId);
  assert.equal(planLinked.source_ref.parentKind, 'plan');
  assert.equal(planLinked.source_ref.locatorLabel, 'таблица 1, строка 2');
  assert.ok(dirLinked, 'directive-linked assignment returned');
  assert.equal(dirLinked.source_document_id, dirDoc.documentId);
  assert.equal(dirLinked.source_ref.locatorLabel, 'строка 3');

  // Verify GET /api/directive-archive/:id
  const dirArchiveRes = await fetch(`${base}/api/directive-archive/dir-1`, { headers: owner.headers });
  assert.equal(dirArchiveRes.status, 200);
  const dirArchiveBody = await dirArchiveRes.json();
  assert.equal(dirArchiveBody.item.assignments[0].source_ref.documentId, dirDoc.documentId);
  assert.equal(dirArchiveBody.item.assignments[0].source_ref.locatorLabel, 'строка 3');

  // Verify GET /api/calendar/:id for plan_item AND plan-linked assignment
  const calPlanRes = await fetch(`${base}/api/calendar/cal-plan-1`, { headers: executor.headers });
  assert.equal(calPlanRes.status, 200);
  const calPlanBody = await calPlanRes.json();
  assert.equal(calPlanBody.source_document_id, planDoc.documentId);
  assert.equal(calPlanBody.source_ref.documentId, planDoc.documentId);
  assert.equal(calPlanBody.source_ref.locatorLabel, 'таблица 1, строка 2');

  const calAssignRes = await fetch(`${base}/api/calendar/cal-assign-plan-1`, { headers: executor.headers });
  assert.equal(calAssignRes.status, 200);
  const calAssignBody = await calAssignRes.json();
  assert.equal(calAssignBody.source_document_id, planDoc.documentId);
  assert.equal(calAssignBody.source_ref.documentId, planDoc.documentId);
  assert.equal(calAssignBody.source_ref.locatorLabel, 'таблица 1, строка 2');

  // Verify meeting, decision, periodic_task, manual calendar items + active lifecycle check
  const protoText = 'Протокол № 5\n1. О плане работы\nРешили: утвердить график до 10.10.2026';
  const protoPath = join(root, 'proto.txt');
  await writeFile(protoPath, protoText);
  const protoDoc = registerDocument(db, {
    workspaceId,
    title: 'Протокол № 5',
    originalName: 'proto.txt',
    mediaType: 'text/plain',
    detectedFormat: 'text',
    blob: { sha256: 'd'.repeat(64), sizeBytes: Buffer.byteLength(protoText), storagePath: protoPath }
  });
  db.run("UPDATE document_versions SET processing_status = 'processed', extracted_text = ? WHERE id = ?", protoText, protoDoc.versionId);
  ensureObjectPolicy(db, {
    workspaceId,
    objectKind: 'document',
    objectId: protoDoc.documentId,
    ownerPersonId: owner.personId,
    accessScope: 'workspace'
  });
  db.run(`
    INSERT INTO meetings(id, workspace_id, source_document_version_id, protocol_number, meeting_date, title, confidence, status, evidence_json, created_at, updated_at)
    VALUES ('meet-1', ?, ?, '5', '2026-09-10', 'Заседание кафедры № 5', 0.9, 'confirmed', ?, ?, ?)
  `, workspaceId, protoDoc.versionId, JSON.stringify({ lineStart: 1, lineEnd: 1 }), now, now);
  db.run(`
    INSERT INTO agenda_items(id, meeting_id, item_no, title, decision_text, evidence_json, created_at)
    VALUES ('ag-1', 'meet-1', 1, 'О плане работы', 'утвердить график до 10.10.2026', ?, ?)
  `, JSON.stringify({ lineStart: 2, lineEnd: 3 }), now);
  db.run(`
    INSERT INTO decisions(id, agenda_item_id, text, due_date, status, evidence_json, created_at)
    VALUES ('dec-1', 'ag-1', 'утвердить график до 10.10.2026', '2026-10-10', 'confirmed', ?, ?)
  `, JSON.stringify({ lineStart: 3, lineEnd: 3 }), now);
  db.run(`
    INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, all_day, category, importance, status, item_kind, created_at, updated_at)
    VALUES ('cal-meet-1', ?, 'meeting', 'meet-1', 'Заседание № 5', '2026-09-10', 1, 'organizational', 'normal', 'confirmed', 'event', ?, ?)
  `, workspaceId, now, now);
  db.run(`
    INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, all_day, category, importance, status, item_kind, created_at, updated_at)
    VALUES ('cal-dec-1', ?, 'decision', 'dec-1', 'Срок: О плане работы', '2026-10-10', 1, 'organizational', 'high', 'open', 'task', ?, ?)
  `, workspaceId, now, now);
  db.run(`
    INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, all_day, category, importance, status, item_kind, created_at, updated_at)
    VALUES ('cal-manual-1', ?, 'manual', 'cal-manual-1', 'Личная заметка', '2026-09-12', 1, 'everyday', 'normal', 'open', 'task', ?, ?)
  `, workspaceId, now, now);

  const calMeet = await (await fetch(`${base}/api/calendar/cal-meet-1`, { headers: owner.headers })).json();
  assert.equal(calMeet.source_ref.documentId, protoDoc.documentId);
  assert.equal(calMeet.source_ref.locatorLabel, 'строка 1');

  const calDec = await (await fetch(`${base}/api/calendar/cal-dec-1`, { headers: owner.headers })).json();
  assert.equal(calDec.source_ref.documentId, protoDoc.documentId);
  assert.equal(calDec.source_ref.locatorLabel, 'строка 3');

  const calManual = await (await fetch(`${base}/api/calendar/cal-manual-1`, { headers: owner.headers })).json();
  assert.equal(calManual.source_ref.parentKind, 'manual');
  assert.equal(calManual.source_ref.documentId, null);

  // Active lifecycle check on fragment endpoint
  db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", protoDoc.documentId);
  const archivedFrag = await fetch(`${base}/api/documents/${protoDoc.documentId}/fragment?lineStart=1`, { headers: owner.headers });
  assert.equal(archivedFrag.status, 409);
});

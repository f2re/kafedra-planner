import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { storeGeneratedFile } from '../packages/document-intake/src/blob-store.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { ensureObjectPolicy, setObjectAccess } from '../packages/access-control/src/service.mjs';
import { listZipEntries, readZipEntry, writeZipArchive } from '../packages/plan-docx/src/archive.mjs';
import { wordVisibleText } from '../packages/plan-docx/src/ooxml-shared.mjs';
import { createXlsxBuffer } from '../packages/plan-docx/src/xlsx-writer.mjs';
import {
  addAgendaItem,
  createMeeting,
  exportMeetingQuestions,
  listMeetingQuestions,
  listMeetings,
  listQuestionExportTemplates,
  registerMeetingTemplateCatalogEntry,
  saveMeetingSettings,
  uploadMeetingTemplate
} from '../packages/protocols/src/meetings.mjs';

function addPerson(database, workspaceId, id, name) {
  const now = '2026-09-01T00:00:00.000Z';
  database.run(`
    INSERT INTO people(id, workspace_id, display_name, normalized_name, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'active', ?, ?)
  `, id, workspaceId, name, name.toLocaleLowerCase('ru-RU'), now, now);
}

async function createMinimalDocx(filePath, bodyXml) {
  await writeZipArchive(filePath, {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`
  });
}

async function registerSourceDoc(database, config, workspaceId, {
  docId,
  versionId,
  title,
  ownerPersonId = null,
  accessScope = 'workspace',
  lifecycleStatus = 'active'
}) {
  const now = '2026-09-01T00:00:00.000Z';
  await mkdir(config.tempDir, { recursive: true });
  const tmpFile = join(config.tempDir, `${docId}.txt`);
  await writeFile(tmpFile, title, 'utf8');
  const blob = await storeGeneratedFile(tmpFile, {
    blobDir: config.blobDir,
    mediaType: 'text/plain'
  });
  database.run(`
    INSERT OR IGNORE INTO file_blobs(sha256, size_bytes, media_type, storage_path, created_at)
    VALUES (?, ?, ?, ?, ?)
  `, blob.sha256, blob.sizeBytes, blob.mediaType, blob.storagePath, now);
  database.run(`
    INSERT INTO documents(id, workspace_id, title, document_type, status, lifecycle_status, current_version_id, created_at, updated_at)
    VALUES (?, ?, ?, 'protocol', 'processed', ?, ?, ?, ?)
  `, docId, workspaceId, title, lifecycleStatus, versionId, now, now);
  database.run(`
    INSERT INTO document_versions(id, document_id, version_no, blob_sha256, original_name, media_type, detected_format, processing_status, upload_key, uploaded_at)
    VALUES (?, ?, 1, ?, ?, 'text/plain', 'txt', 'processed', ?, ?)
  `, versionId, docId, blob.sha256, `${docId}.txt`, `doc:${docId}`, now);
  ensureObjectPolicy(database, {
    workspaceId,
    objectKind: 'document',
    objectId: docId,
    ownerPersonId,
    accessScope,
    now
  });
}

test('createXlsxBuffer формирует валидный XLSX с кириллицей, экранированием XML и заморозкой шапки', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'kafedra-xlsx-test-'));
  try {
    const buffer = await createXlsxBuffer({
      sheetName: 'Вопросы: 2026/2027*',
      title: 'Вопросы заседаний кафедры',
      subtitle: 'Период: все годы · <проверка & "кавычки">',
      columns: [
        { key: 'protocol', label: 'Протокол №' },
        { key: 'title', label: 'Вопрос повестки' },
        { key: 'decision', label: 'Решение' }
      ],
      rows: [
        {
          protocol: '12',
          title: 'Об утверждении нагрузки & планов <2026>\x00\x07',
          decision: 'Утвердить "единогласно" & разослать'
        }
      ]
    });
    const outPath = join(workDir, 'test.xlsx');
    await writeFile(outPath, buffer);
    const entries = await listZipEntries(outPath);
    assert.ok(entries.includes('[Content_Types].xml'));
    assert.ok(entries.includes('_rels/.rels'));
    assert.ok(entries.includes('xl/workbook.xml'));
    assert.ok(entries.includes('xl/_rels/workbook.xml.rels'));
    assert.ok(entries.includes('xl/styles.xml'));
    assert.ok(entries.includes('xl/worksheets/sheet1.xml'));

    const sheetXml = (await readZipEntry(outPath, 'xl/worksheets/sheet1.xml')).toString('utf8');
    const stylesXml = (await readZipEntry(outPath, 'xl/styles.xml')).toString('utf8');
    assert.match(stylesXml, /wrapText="1"/u);
    assert.match(sheetXml, /<pane ySplit="3"[^>]*state="frozen"/u);
    assert.match(sheetXml, /Об утверждении нагрузки &amp; планов &lt;2026&gt;/u);
    assert.ok(!sheetXml.includes('\x00'));
    assert.ok(!sheetXml.includes('\x07'));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('listMeetings, listMeetingQuestions и exportMeetingQuestions (CSV/XLSX/DOCX и свои шаблоны)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-qexport-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_PREVIEW_ENABLED: 'false' });
  const database = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  try {
    const ws = ensureDefaultWorkspace(database).id;
    addPerson(database, ws, 'person_chair', 'Иванов Иван Иванович');
    addPerson(database, ws, 'person_sec', 'Петрова Анна Сергеевна');

    // Legacy {{AGENDA}} template for meeting settings
    const baseTplPath = join(root, 'base-protocol.docx');
    await createMinimalDocx(baseTplPath, `
      <w:p><w:r><w:t>{{DOCUMENT_KIND}}</w:t></w:r></w:p>
      <w:p><w:r><w:t>Протокол №{{PROTOCOL_NUMBER}} от {{MEETING_DATE}}</w:t></w:r></w:p>
      <w:p><w:r><w:t>{{AGENDA}}</w:t></w:r></w:p>
    `);
    const uploadedBase = await uploadMeetingTemplate(database, config, ws, (await import('node:fs')).createReadStream(baseTplPath), {
      kind: 'protocol',
      originalName: 'base-protocol.docx',
      actorPersonId: 'person_sec'
    });
    registerMeetingTemplateCatalogEntry(database, ws, uploadedBase, {
      kind: 'protocol',
      displayName: 'Базовый шаблон',
      actorPersonId: 'person_sec'
    });

    // Custom table placeholder template
    const customTplPath = join(root, 'custom-table-template.docx');
    await createMinimalDocx(customTplPath, `
      <w:p><w:r><w:t>{{EXPORT_TITLE}}</w:t></w:r></w:p>
      <w:p><w:r><w:t>{{SUBTITLE}}</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:r><w:t>№</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Вопрос</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Решение</w:t></w:r></w:p></w:tc></w:tr>
        <w:tr><w:tc><w:p><w:r><w:t>{{item_no}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{title}}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{{decision}}</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
    `);
    const uploadedCustom = await uploadMeetingTemplate(database, config, ws, (await import('node:fs')).createReadStream(customTplPath), {
      kind: 'extract',
      originalName: 'custom-table-template.docx',
      actorPersonId: 'person_sec'
    });
    registerMeetingTemplateCatalogEntry(database, ws, uploadedCustom, {
      kind: 'extract',
      displayName: 'Табличный шаблон выгрузки',
      actorPersonId: 'person_sec'
    });

    saveMeetingSettings(database, ws, {
      protocolTemplateVersionId: uploadedBase.version_id,
      extractTemplateVersionId: uploadedBase.version_id,
      quorum: 7,
      chairpersonPersonId: 'person_chair',
      secretaryPersonId: 'person_sec'
    }, 'person_sec');

    const m2025 = createMeeting(database, ws, {
      meetingDate: '2025-11-20',
      protocolNumber: '11',
      title: 'Осеннее заседание 2025'
    }, 'person_sec');
    addAgendaItem(database, ws, m2025.id, {
      title: 'Об утверждении тем ВКР студентов',
      heardText: 'Слушали руководителя программы',
      discussedText: 'Замечаний не поступило',
      decisionText: '=Утвердить темы ВКР',
      responsibleRaw: 'Сидоров С.С.',
      dueDate: '2025-12-01'
    }, 'person_sec');

    const m2026 = createMeeting(database, ws, {
      meetingDate: '2026-09-15',
      protocolNumber: '4',
      title: 'Сентябрьское заседание 2026'
    }, 'person_sec');
    addAgendaItem(database, ws, m2026.id, {
      title: 'О ходе подготовки научной конференции',
      heardText: 'Слушали оргкомитет',
      decisionText: 'Подготовить программу конференции',
      responsibleRaw: 'Кузнецова Е.В.',
      dueDate: '2026-10-10'
    }, 'person_sec');
    addAgendaItem(database, ws, m2026.id, {
      title: 'Разное (вопрос без решения)',
      heardText: 'Текущие объявления'
    }, 'person_sec');

    // Cross-year listMeetings & agenda text search
    const allMeetings = listMeetings(database, ws, { year: 'all' });
    assert.equal(allMeetings.length, 2);

    const byAgendaText = listMeetings(database, ws, { year: 'all', query: 'оргкомитет' });
    assert.equal(byAgendaText.length, 1);
    assert.equal(byAgendaText[0].id, m2026.id);

    const byChair = listMeetings(database, ws, { year: 'all', query: 'иванов' });
    assert.equal(byChair.length, 2);

    // listMeetingQuestions filters
    const allQuestions = listMeetingQuestions(database, ws, { year: 'all' });
    assert.equal(allQuestions.length, 3);

    const q2025 = listMeetingQuestions(database, ws, { year: 2025 });
    assert.equal(q2025.length, 1);
    assert.equal(q2025[0].protocol_number, '11');

    const undecided = listMeetingQuestions(database, ws, { year: 'all', decisionState: 'undecided' });
    assert.equal(undecided.length, 1);
    assert.match(undecided[0].title, /без решения/u);

    const withDue = listMeetingQuestions(database, ws, { year: 'all', decisionState: 'with_due_date' });
    assert.equal(withDue.length, 2);

    const searched = listMeetingQuestions(database, ws, { year: 'all', q: 'Кузнецова' });
    assert.equal(searched.length, 1);
    assert.equal(searched[0].meeting_id, m2026.id);

    // ACL predicate hides restricted meeting
    const aclFiltered = listMeetingQuestions(database, ws, {
      year: 'all',
      canRead: (row) => row.meeting_id !== m2025.id
    });
    assert.equal(aclFiltered.length, 2);
    assert.ok(aclFiltered.every((q) => q.meeting_id === m2026.id));

    // Export templates list
    const templates = listQuestionExportTemplates(database, ws);
    assert.ok(templates.some((t) => t.id === 'table_summary'));
    assert.ok(templates.some((t) => t.id === 'decisions_register'));
    assert.ok(templates.some((t) => t.id === 'protocol_digest'));
    assert.ok(templates.some((t) => t.templateVersionId === uploadedCustom.version_id));

    // CSV export: UTF-8 BOM + formula neutralization
    const csvExport = await exportMeetingQuestions(database, ws, {
      format: 'csv',
      filters: { year: 'all' },
      columns: ['protocol_number', 'title', 'decision_text']
    });
    assert.match(csvExport.mediaType, /text\/csv/u);
    const csvText = csvExport.buffer.toString('utf8');
    assert.ok(csvText.startsWith('\uFEFF'));
    assert.ok(csvText.includes("'=Утвердить темы ВКР"));
    assert.ok(csvText.includes('\r\n'));

    // XLSX export
    const xlsxExport = await exportMeetingQuestions(database, ws, {
      format: 'xlsx',
      filters: { year: 'all' },
      title: 'Свод вопросов 2025-2026'
    });
    assert.equal(xlsxExport.count, 3);
    const xlsxFile = join(root, 'out.xlsx');
    await writeFile(xlsxFile, xlsxExport.buffer);
    const xlsxSheet = (await readZipEntry(xlsxFile, 'xl/worksheets/sheet1.xml')).toString('utf8');
    assert.match(xlsxSheet, /Свод вопросов 2025-2026/u);
    assert.match(xlsxSheet, /О ходе подготовки научной конференции/u);

    // Built-in DOCX templates
    for (const tplId of ['table_summary', 'decisions_register', 'protocol_digest']) {
      const res = await exportMeetingQuestions(database, ws, {
        format: 'docx',
        templateId: tplId,
        filters: { year: 'all' }
      });
      const docxFile = join(root, `${tplId}.docx`);
      await writeFile(docxFile, res.buffer);
      const docXml = (await readZipEntry(docxFile, 'word/document.xml')).toString('utf8');
      const visible = wordVisibleText(docXml);
      assert.match(visible, /научной конференции/u);
      assert.match(visible, /ВКР/u);
    }

    // Custom uploaded DOCX template
    const customRes = await exportMeetingQuestions(database, ws, {
      format: 'docx',
      templateVersionId: uploadedCustom.version_id,
      filters: { year: 'all' },
      title: 'Пользовательский отчёт'
    });
    const customDocx = join(root, 'custom-out.docx');
    await writeFile(customDocx, customRes.buffer);
    const customVisible = wordVisibleText((await readZipEntry(customDocx, 'word/document.xml')).toString('utf8'));
    assert.match(customVisible, /Пользовательский отчёт/u);
    assert.match(customVisible, /О ходе подготовки научной конференции/u);
    assert.match(customVisible, /Подготовить программу конференции/u);

    // Audit log recorded
    const audits = database.all("SELECT * FROM audit_log WHERE workspace_id = ? AND action = 'meeting.questions.exported'", ws);
    assert.ok(audits.length >= 5);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('API /api/meetings/questions, /api/meetings/export-templates, /api/meetings/questions/export с ACL', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-qapi-'));
  const config = loadConfig({
    KAFEDRA_DATA_DIR: root,
    KAFEDRA_AUTH_ENABLED: 'true',
    KAFEDRA_AUTH_MODE: 'accounts',
    KAFEDRA_OCR_ENABLED: 'false',
    KAFEDRA_PREVIEW_ENABLED: 'false'
  });
  const database = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(database).id;
  const app = createApp({ database, config, logger: { info() {}, error() {}, warn() {} } });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((resolveClose) => app.close(resolveClose));
    database.close();
    await rm(root, { recursive: true, force: true });
  });

  const api = `http://127.0.0.1:${app.address().port}/api`;
  async function login(username, role = 'staff') {
    const personId = createPerson(database, ws, { displayName: username }).id;
    const password = 'Meetings-acl-fixture-2026';
    createAuthAccount(database, ws, { username, personId, password, role });
    const res = await fetch(`${api}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    return {
      personId,
      headers: {
        cookie: res.headers.get('set-cookie').split(';')[0],
        'x-csrf-token': body.csrfToken
      }
    };
  }

  const owner = await login('meeting-owner', 'staff');
  const reader = await login('meeting-reader', 'staff');

  // Public (workspace) source doc & restricted source doc
  await registerSourceDoc(database, config, ws, {
    docId: 'doc_public_m',
    versionId: 'docv_public_m',
    title: 'Публичный протокол 2026',
    ownerPersonId: owner.personId,
    accessScope: 'workspace'
  });
  await registerSourceDoc(database, config, ws, {
    docId: 'doc_secret_m',
    versionId: 'docv_secret_m',
    title: 'Закрытый протокол 2026',
    ownerPersonId: owner.personId,
    accessScope: 'restricted'
  });

  const now = '2026-09-15T10:00:00.000Z';
  database.run(`
    INSERT INTO meetings(id, workspace_id, source_document_version_id, protocol_number, meeting_date, title, created_by_person_id, status, evidence_json, created_at, updated_at)
    VALUES ('m_public', ?, 'docv_public_m', '1', '2026-09-10', 'Открытое заседание', ?, 'confirmed', '{}', ?, ?)
  `, ws, owner.personId, now, now);
  database.run(`
    INSERT INTO meetings(id, workspace_id, source_document_version_id, protocol_number, meeting_date, title, created_by_person_id, status, evidence_json, created_at, updated_at)
    VALUES ('m_secret', ?, 'docv_secret_m', '2', '2026-09-12', 'Закрытое заседание', ?, 'confirmed', '{}', ?, ?)
  `, ws, owner.personId, now, now);

  addAgendaItem(database, ws, 'm_public', {
    title: 'Публичный вопрос повестки',
    decisionText: 'Принять к сведению'
  }, owner.personId);
  addAgendaItem(database, ws, 'm_secret', {
    title: 'Секретный вопрос повестки',
    decisionText: 'Ограниченный доступ'
  }, owner.personId);

  // Reader only sees public meeting & public question
  const listRes = await fetch(`${api}/meetings?year=all`, { headers: reader.headers });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0].id, 'm_public');

  const qRes = await fetch(`${api}/meetings/questions?year=all`, { headers: reader.headers });
  assert.equal(qRes.status, 200);
  const qBody = await qRes.json();
  assert.equal(qBody.total, 1);
  assert.equal(qBody.questions[0].title, 'Публичный вопрос повестки');
  assert.ok(qBody.years.includes(2026));
  assert.ok(qBody.templates.some((tpl) => tpl.id === 'table_summary'));

  // Owner sees both
  const ownerQRes = await fetch(`${api}/meetings/questions?year=all`, { headers: owner.headers });
  assert.equal(ownerQRes.status, 200);
  const ownerQBody = await ownerQRes.json();
  assert.equal(ownerQBody.total, 2);

  // Direct GET on secret meeting returns 403 for reader
  const secretMeetingRes = await fetch(`${api}/meetings/m_secret`, { headers: reader.headers });
  assert.equal(secretMeetingRes.status, 403);

  // Export templates endpoint
  const tplRes = await fetch(`${api}/meetings/export-templates`, { headers: reader.headers });
  assert.equal(tplRes.status, 200);
  const tplBody = await tplRes.json();
  assert.ok(tplBody.templates.length >= 3);

  // Export XLSX via API (reader cannot leak secret question even if requested by questionIds)
  const secretQuestionId = ownerQBody.questions.find((q) => q.meeting_id === 'm_secret').agenda_item_id;
  const exportRes = await fetch(`${api}/meetings/questions/export`, {
    method: 'POST',
    headers: { ...reader.headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      format: 'csv',
      filters: { year: 'all' },
      questionIds: [secretQuestionId]
    })
  });
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.headers.get('content-disposition') || '', /filename\*=UTF-8''/u);
  const exportedCsv = await exportRes.text();
  assert.ok(!exportedCsv.includes('Секретный вопрос повестки'));

  // Export XLSX binary for owner
  const xlsxRes = await fetch(`${api}/meetings/questions/export`, {
    method: 'POST',
    headers: { ...owner.headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      format: 'xlsx',
      filters: { year: 'all' }
    })
  });
  assert.equal(xlsxRes.status, 200);
  assert.match(xlsxRes.headers.get('content-type') || '', /spreadsheetml\.sheet/u);
  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  assert.equal(xlsxBuf[0], 0x50); // 'P'
  assert.equal(xlsxBuf[1], 0x4b); // 'K'
});

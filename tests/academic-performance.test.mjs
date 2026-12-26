import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { replaceDocumentBlocks } from '../packages/storage/src/document-structure.mjs';
import { correctionSource, saveOcrCorrection } from '../packages/storage/src/ocr-corrections.mjs';
import { parseTesseractTsv } from '../packages/document-intake/src/ocr.mjs';
import { pdfBboxHtmlToBlocks } from '../packages/document-intake/src/structure.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import {
  academicExport,
  academicDisciplineDetails,
  academicHierarchy,
  academicRestoreTarget,
  analyzeAcademicPerformance,
  archiveAcademicImport,
  getAcademicImport,
  importAcademicPerformance,
  listAcademicImports,
  normalizeGrade,
  restoreAcademicImport
} from '../packages/academic-performance/src/service.mjs';
import { columnLetters } from '../packages/academic-performance/src/table.mjs';

const migrationsDir = resolve('migrations');

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-academic-performance-'));
  const database = new Database(join(root, 'test.sqlite3'), { migrationsDir });
  const workspace = ensureDefaultWorkspace(database);
  return { root, database, workspace };
}

async function closeFixture(env) {
  env.database.close();
  await rm(env.root, { recursive: true, force: true });
}

async function addCsv(database, workspaceId, root, id, content) {
  const path = join(root, `${id}.csv`);
  await writeFile(path, content, 'utf8');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const now = new Date().toISOString();
  database.run(
    'INSERT INTO file_blobs(sha256,size_bytes,media_type,storage_path,created_at) VALUES (?,?,?,?,?)',
    sha256,
    Buffer.byteLength(content),
    'text/csv',
    path,
    now
  );
  database.run(`
    INSERT INTO documents(id,workspace_id,title,document_type,status,current_version_id,created_at,updated_at)
    VALUES (?,?,?,'other','processed',?,?,?)
  `, id, workspaceId, id, `${id}_version`, now, now);
  database.run(`
    INSERT INTO document_versions(
      id,document_id,version_no,blob_sha256,original_name,media_type,detected_format,processing_status,uploaded_at
    ) VALUES (?,?,1,?,?,'text/csv','csv','processed',?)
  `, `${id}_version`, id, sha256, `${id}.csv`, now);
  return id;
}

function cellMetadata() {
  return {
    academicYear: { mode: 'cell', sheetName: 'Таблица', cell: 'B1' },
    semester: { mode: 'cell', sheetName: 'Таблица', cell: 'B2' },
    groupCode: { mode: 'cell', sheetName: 'Таблица', cell: 'B3' }
  };
}

function manualMetadata() {
  return {
    academicYear: { mode: 'manual', value: '2026/2027' },
    semester: { mode: 'manual', value: '1' },
    groupCode: { mode: 'manual', value: 'ИВТ-31' }
  };
}

function profile() {
  return {
    sheetName: 'Таблица',
    headerRow: 5,
    studentColumn: 2,
    disciplines: [
      { column: 3, name: 'Математика' },
      { column: 4, name: 'Физика' }
    ]
  };
}

test('оценки, метаполя из ячеек и адреса после Z нормализуются детерминированно', () => {
  assert.deepEqual(normalizeGrade('5'), {
    kind: 'accepted', raw: '5', category: 'excellent', numericValue: 5, rule: 'numeric_5'
  });
  assert.equal(normalizeGrade('н/а').category, 'not_attested');
  assert.equal(normalizeGrade('-').kind, 'empty');
  assert.equal(normalizeGrade('зачтено').kind, 'review');
  assert.equal(columnLetters(1), 'A');
  assert.equal(columnLetters(26), 'Z');
  assert.equal(columnLetters(27), 'AA');
  assert.equal(columnLetters(703), 'AAA');
});

test('ведомость группируется по учебному году и семестру, а каждая оценка сохраняет источник', async () => {
  const env = await fixture();
  try {
    const { database, workspace, root } = env;
    const actor = createPerson(database, workspace.id, { displayName: 'Оператор ведомостей' });
    const documentId = await addCsv(database, workspace.id, root, 'grades_first', [
      'Учебный год;2026/2027',
      'Семестр;1 семестр',
      'Группа;ИВТ-31',
      'Ведомость итоговой аттестации',
      '№;ФИО;Математика;Физика',
      '1;Иванов Иван;5;н/а',
      '2;Петрова Анна;4;3',
      '3;Сидоров Пётр;2;зачтено',
      ';Без имени;3;4',
      '5;;3;4'
    ].join('\n'));

    const analysis = await analyzeAcademicPerformance(database, workspace.id, documentId);
    assert.equal(analysis.ready, true);
    assert.equal(analysis.preferredSheet, 'Таблица');
    assert.equal(analysis.sheets[0].headerRow, 5);
    assert.equal(analysis.sheets[0].studentColumn, 2);
    assert.equal(analysis.metadata.academicYear.preferred.cell, 'B1');
    assert.equal(analysis.metadata.semester.preferred.cell, 'B2');
    assert.equal(analysis.metadata.groupCode.preferred.cell, 'B3');

    await assert.rejects(importAcademicPerformance(database, workspace.id, {
      documentId, metadata: cellMetadata(), profile: profile(), idempotencyKey: 'academic-first-auto', automatic: true
    }, actor.id), error => error.code === 'academic_check_mapping');
    assert.equal(database.get('SELECT COUNT(*) AS total FROM academic_grade_imports').total, 0);

    const run = await importAcademicPerformance(database, workspace.id, {
      documentId,
      metadata: cellMetadata(),
      profile: profile(),
      idempotencyKey: 'academic-first'
    }, actor.id);

    assert.equal(run.processing_status, 'completed_with_review');
    assert.equal(run.is_current, true);
    assert.equal(run.lifecycle_status, 'active');
    assert.equal(run.academic_year, '2026/2027');
    assert.equal(run.semester, 1);
    assert.equal(run.group_code, 'ИВТ-31');
    assert.equal(run.total_students, 4);
    assert.equal(run.summary.length, 2);
    assert.equal(run.issue_count, 1);
    assert.deepEqual(
      run.metadata.map((item) => [item.fieldKey, item.sourceKind, item.locator.cell]),
      [
        ['academicYear', 'cell', 'B1'],
        ['groupCode', 'cell', 'B3'],
        ['semester', 'cell', 'B2']
      ]
    );

    const mathematics = run.summary.find((item) => item.discipline === 'Математика');
    assert.deepEqual({
      excellent: mathematics.excellent,
      good: mathematics.good,
      satisfactory: mathematics.satisfactory,
      unsatisfactory: mathematics.unsatisfactory,
      notAttested: mathematics.not_attested,
      review: mathematics.needs_review,
      average: mathematics.average_grade
    }, {
      excellent: 1,
      good: 1,
      satisfactory: 1,
      unsatisfactory: 1,
      notAttested: 0,
      review: 0,
      average: 3.5
    });
    const physics = run.summary.find((item) => item.discipline === 'Физика');
    assert.equal(physics.not_attested, 1);
    assert.equal(physics.needs_review, 1);
    assert.equal(physics.average_grade, 3.5);

    const evidence = database.get(`
      SELECT cell_address, raw_value, normalization_rule, source_locator_json
      FROM academic_grade_records
      WHERE import_id = ? AND cell_address = 'D8'
    `, run.id);
    assert.equal(evidence.raw_value, 'зачтено');
    assert.equal(evidence.normalization_rule, 'unrecognized');
    assert.equal(JSON.parse(evidence.source_locator_json).cell, 'D8');

    const hierarchy = academicHierarchy([run]);
    assert.equal(hierarchy[0].academicYear, '2026/2027');
    assert.equal(hierarchy[0].semesters[0].semester, 1);
    assert.equal(hierarchy[0].semesters[0].groups[0].groupCode, 'ИВТ-31');

    const repeated = await importAcademicPerformance(database, workspace.id, {
      documentId,
      metadata: cellMetadata(),
      profile: profile(),
      idempotencyKey: 'academic-first'
    }, actor.id);
    assert.equal(repeated.id, run.id);
    assert.equal(database.get('SELECT COUNT(*) AS n FROM academic_grade_imports').n, 1);
    assert.deepEqual(database.foreignKeyCheck(), []);
    assert.equal(database.quickCheck(), true);
  } finally {
    await closeFixture(env);
  }
});

test('новая успешная версия заменяет прежнюю без двойного учёта; архив и восстановление обратимы', async () => {
  const env = await fixture();
  try {
    const { database, workspace, root } = env;
    const actor = createPerson(database, workspace.id, { displayName: 'Оператор версий' });
    const firstDocument = await addCsv(database, workspace.id, root, 'grades_version_1', [
      'Учебный год;2026/2027',
      'Семестр;1',
      'Группа;ИВТ-31',
      'Версия 1',
      '№;ФИО;Математика;Физика',
      '1;Иванов Иван;5;5',
      '2;Петрова Анна;4;4'
    ].join('\n'));
    const first = await importAcademicPerformance(database, workspace.id, {
      documentId: firstDocument,
      metadata: cellMetadata(),
      profile: profile(),
      idempotencyKey: 'academic-version-1'
    }, actor.id);

    const secondDocument = await addCsv(database, workspace.id, root, 'grades_version_2', [
      'Учебный год;2026/2027',
      'Семестр;1',
      'Группа;ИВТ-31',
      'Версия 2',
      '№;ФИО;Математика;Физика',
      '1;Иванов Иван;3;3',
      '2;Петрова Анна;2;н/а'
    ].join('\n'));
    const guarded = { documentId: secondDocument, metadata: manualMetadata(), profile: profile(), idempotencyKey: 'academic-version-2' };
    for (const guard of [{ automatic: true }, { expectedCurrentId: null }, { expectedCurrentId: 'stale' }]) {
      await assert.rejects(importAcademicPerformance(database, workspace.id, { ...guarded, ...guard }, actor.id),
        error => error.code === 'academic_slot_occupied' && error.details.currentId === first.id);
      assert.equal(getAcademicImport(database, workspace.id, first.id).is_current, true);
    }
    const second = await importAcademicPerformance(database, workspace.id, {
      ...guarded, expectedCurrentId: first.id
    }, actor.id);

    const old = getAcademicImport(database, workspace.id, first.id);
    assert.equal(old.is_current, false);
    assert.equal(old.lifecycle_status, 'superseded');
    assert.equal(old.superseded_by_import_id, second.id);
    assert.equal(second.is_current, true);
    assert.ok(second.metadata.every((item) => item.sourceKind === 'manual'));

    const current = listAcademicImports(database, workspace.id);
    assert.deepEqual(current.map((item) => item.id), [second.id]);
    const history = listAcademicImports(database, workspace.id, { includeHistory: true });
    assert.equal(history.length, 2);

    const csv = academicExport(database, workspace.id, current.map((item) => item.id), 'csv');
    assert.match(csv.body, /2026\/2027;1;ИВТ-31;Математика;2;0;0;1;1;0;0;2,50/u);
    assert.doesNotMatch(csv.body, /;2;2;0;0;0;0;0;4,50/u);
    const json = JSON.parse(academicExport(database, workspace.id, [second.id], 'json').body);
    assert.equal(json.report.rows.length, 2);
    assert.ok(json.metadata.every((item) => item.import_id === second.id));
    const sources = JSON.parse(academicExport(database, workspace.id, [second.id], 'sources').body);
    assert.ok(sources.grades.some((item) => item.cell_address === 'D7'));

    const archived = archiveAcademicImport(database, workspace.id, second.id, actor.id, 'Загружена ошибочно');
    assert.equal(archived.lifecycle_status, 'archived');
    assert.equal(archived.is_current, false);
    assert.equal(listAcademicImports(database, workspace.id).length, 0);

    const restored = restoreAcademicImport(database, workspace.id, first.id, actor.id);
    assert.equal(restored.lifecycle_status, 'active');
    assert.equal(restored.is_current, true);
    assert.equal(getAcademicImport(database, workspace.id, second.id).is_current, false);
    assert.deepEqual(database.foreignKeyCheck(), []);
    assert.equal(database.quickCheck(), true);
  } finally {
    await closeFixture(env);
  }
});

test('журнал по темам распознаёт раздельные ФИО и сохраняет все повторные столбцы с адресами', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws }, root } = env;
  const documentId = await addCsv(db, ws, root, 'topics', [
    'Ведомость группы', '', 'Дисциплина;Метеорология', 'Группа;ГМ-42',
    '№;Фамилия;Имя;Отчество;Тема 1;Тема 1;Тема 2;Средний балл',
    '1;Петров;Иван;Алексеевич;5;4;3;4', '2;Лебедева;Ольга;Олеговна;3;;н/а;3',
    '3;Орлов;Никита;Ильич;;;;', ';Итого;;;;3;3;3'
  ].join('\n'));
  const analyzed = await analyzeAcademicPerformance(db, ws, documentId);
  const [sheet] = analyzed.sheets;
  assert.equal(sheet.headerRow, 5);
  assert.equal(sheet.firstDataRow, 6);
  assert.deepEqual(sheet.studentColumns, [2, 3, 4]);
  assert.equal(sheet.mode, 'topics');
  assert.equal(sheet.disciplineName, 'Метеорология');
  assert.equal(sheet.disciplineCell, 'B3');
  assert.equal(sheet.preview[0].student, 'Петров Иван Алексеевич');
  assert.equal(analyzed.metadata.groupCode.preferred.value, 'ГМ-42');
  assert.deepEqual(sheet.disciplines.map(item => item.name), ['Тема 1', 'Тема 1 (2)', 'Тема 2']);
  const body = { documentId, metadata: manualMetadata(), profile: { ...sheet, sheetName: sheet.name },
    idempotencyKey: 'topics-first' };
  const run = await importAcademicPerformance(db, ws, body);
  assert.equal(run.discipline_count, 1);
  assert.equal(run.total_students, 3);
  assert.equal(run.issue_count, 0);
  assert.equal(run.accepted_cells, 5);
  assert.equal(run.summary.length, 1);
  const [subject] = run.summary;
  assert.equal(subject.topic_count, 3);
  assert.equal(subject.recorded_values, 5);
  assert.equal(subject.average_grade, 3.75);
  assert.equal(subject.students_with_values, 2);
  assert.equal(subject.discipline, 'Метеорология');
  const { academicPeriodTotals, academicReportExport } = await import('../packages/academic-performance/src/report.mjs');
  const details = r => academicDisciplineDetails(db, ws, r.id, subject.discipline_id).items;
  const points = details(run);
  assert.equal(points.length, 9);
  const petrov = points.find(item => item.cell_address === 'F6');
  assert.deepEqual(petrov.student_cells, ['B6', 'C6', 'D6']);
  assert.equal(petrov.raw_value, '4');
  assert.equal(petrov.topic, 'Тема 1 (2)');
  assert.equal(petrov.locator.cell, 'F6');
  assert.equal(points.filter(item => item.status === 'empty').length, 4);
  assert.equal(academicPeriodTotals(db, ws, { importIds: [run.id] }).rows[0].recorded_values, 5);
  assert.deepEqual(academicPeriodTotals(db, ws, { importIds: [] }).rows, []);
  const csv = academicReportExport(db, ws, [run.id], 'csv').body;
  assert.match(csv, /Метеорология;Тема 1 \(2\);Петров Иван Алексеевич;4;Таблица;F6/u);

  const next = await importAcademicPerformance(db, ws, {
    ...body, idempotencyKey: 'other-topic', profile: { ...body.profile, disciplineName: 'Физика' }
  });
  assert.equal(listAcademicImports(db, ws).length, 2);
  assert.equal(next.profile.mapping.disciplineCell, undefined);
  const editedBody = { ...body, replacesImportId: run.id, idempotencyKey: 'topics-edit',
    corrections: { B6: 'Петров Иван Александрович', F6: '5', E7: '', G8: '3' } };
  const edit = await importAcademicPerformance(db, ws, editedBody);
  assert.equal((await importAcademicPerformance(db, ws, editedBody)).id, edit.id);
  assert.equal(edit.profile.mapping.disciplineCell, 'B3');
  const corrected = details(edit).find(item => item.cell_address === 'F6');
  assert.equal(corrected.original_name, 'Петров Иван Алексеевич');
  assert.equal(corrected.display_name, 'Петров Иван Александрович');
  assert.equal(corrected.raw_value, '5');
  assert.equal(corrected.original_value, '4');
  assert.equal(details(edit).find(item => item.cell_address === 'E7').original_value, '3');
  assert.equal(details(edit).find(item => item.cell_address === 'E7').status, 'empty');
  assert.equal(details(edit).find(item => item.cell_address === 'G8').raw_value, '3');
  assert.equal(details(run).find(item => item.cell_address === 'F6').raw_value, '4');
  await assert.rejects(importAcademicPerformance(db, ws, { ...editedBody, idempotencyKey: 'stale',
    corrections: { F6: '2' } }), { code: 'academic_edit_stale' });
  assert.equal(getAcademicImport(db, ws, next.id).is_current, true);
  assert.equal(getAcademicImport(db, ws, run.id).is_current, false);
  const deleted = archiveAcademicImport(db, ws, edit.id, null, 'Ошибка загрузки', true);
  assert.ok(deleted.deleted_at);
  assert.deepEqual(listAcademicImports(db, ws).map(r => r.id), [next.id]);
  assert.equal(restoreAcademicImport(db, ws, edit.id, null).deleted_at, null);
  assert.equal(listAcademicImports(db, ws).length, 2);
  assert.deepEqual(db.foreignKeyCheck(), []);
});

test('повторные названия предметов и повтор одного адреса автоматически различаются', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws }, root } = env;
  const documentId = await addCsv(db, ws, root, 'repeat', 'ФИО;Химия;Химия;Физика\nПетров А.А.;5;3;4');
  const analysis = await analyzeAcademicPerformance(db, ws, documentId);
  const [sheet] = analysis.sheets;
  assert.equal(sheet.mode, 'disciplines');
  const run = await importAcademicPerformance(db, ws, { documentId, metadata: manualMetadata(),
    profile: { ...sheet, sheetName: sheet.name, disciplines: [...sheet.disciplines, sheet.disciplines[0]] },
    idempotencyKey: 'repeat' });
  assert.equal(run.discipline_count, 2);
  assert.equal(run.accepted_cells, 3);
  assert.equal(run.issue_count, 0);
  assert.equal(run.summary[0].discipline, 'Химия');
  assert.equal(run.summary[0].average_grade, 4);
  assert.equal(run.summary[0].topic_count, 2);
  assert.equal(run.summary[1].discipline, 'Физика');
});

test('составной заголовок и роль локальной модели ограничены столбцами источника', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws }, root } = env;
  const text = ['Ведомость', 'Ф.И.О.;Аэрология;;', ';Тема 1;Тема 2;Тема 3',
    'Иванов Алексей;4;3;4', 'Петров Пётр;5;4;5'].join('\n');
  const documentId = await addCsv(db, ws, root, 'double', text);
  const { looksLikeAcademicPerformance } = await import('../packages/academic-performance/src/layout.mjs');
  assert.equal(looksLikeAcademicPerformance(text), true);
  assert.equal(looksLikeAcademicPerformance('План работ кафедры\n1. Провести занятия для студентов 2 курса.'), false);
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const received = [];
  const answer = { headerRow: 2, studentColumns: [1], gradeColumns: [2, 3, 4], mode: 'topics', disciplineCell: null };
  const server = createServer(async (req, res) => {
    let s = '';
    for await (const chunk of req) s += chunk;
    received.push(JSON.parse(s).messages.at(-1).content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:' + server.address().port };
  const [sheet] = (await analyzeAcademicPerformance(db, ws, documentId, config)).sheets;
  assert.equal(sheet.firstDataRow, 4);
  assert.equal(sheet.disciplineName, 'Аэрология');
  assert.equal(sheet.modelStatus, 'used');
  assert.doesNotMatch(received[0], /Иванов|Петров/u);
  const run = await importAcademicPerformance(db, ws, { documentId, profile: { ...sheet, sheetName: sheet.name },
    metadata: manualMetadata(), idempotencyKey: 'complex' });
  assert.equal(run.accepted_cells, 6);
  assert.equal(run.issue_count, 0);
  answer.gradeColumns = [2, 999];
  const [fallback] = (await analyzeAcademicPerformance(db, ws, documentId, config)).sheets;
  assert.equal(fallback.modelStatus, 'invalid');
  assert.deepEqual(fallback.disciplines, sheet.disciplines);
  const [invalid] = (await analyzeAcademicPerformance(db, ws, documentId, { ...config, llmEndpoint: 'file:///tmp/model' })).sheets;
  assert.equal(invalid.modelStatus, 'unavailable');
  assert.equal(received.length, 2);

  const split = await addCsv(db, ws, root, 'nested', [
    'ФИО;;;Физика атмосферы;', 'Фамилия;Имя;Отчество;Тема 1;Тема 2', 'Лебедева;Анна;Ивановна;4;5'
  ].join('\n'));
  const [nested] = (await analyzeAcademicPerformance(db, ws, split)).sheets;
  assert.equal(nested.firstDataRow, 3);
  assert.equal(nested.disciplineName, 'Физика атмосферы');
  assert.deepEqual(nested.studentColumns, [1, 2, 3]);
  assert.equal(nested.preview[0].student, 'Лебедева Анна Ивановна');
});

test('удаление исходного документа освобождает место, а восстановление ведомости требует согласия на конкретную замену', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws }, root } = env;
  async function create(id, grade) {
    const documentId = await addCsv(db, ws, root, id, `ФИО;Тема 1;Тема 2\nИванов Иван;${grade};4`);
    return importAcademicPerformance(db, ws, { documentId, metadata: manualMetadata(),
      profile: { sheetName: 'Таблица', headerRow: 1, studentColumn: 1, mode: 'topics', disciplineName: 'Гидрология',
        disciplines: [{ column: 2, name: 'Тема 1' }, { column: 3, name: 'Тема 2' }] },
      idempotencyKey: id });
  }
  const original = await create('first', '5');
  db.run("UPDATE documents SET lifecycle_status = 'deleted' WHERE id = 'first'");
  assert.deepEqual(listAcademicImports(db, ws), []);
  const replacement = await create('second', '3');
  db.run("UPDATE documents SET lifecycle_status = 'active' WHERE id = 'first'");
  const currentIds = () => listAcademicImports(db, ws).map(r => r.id);
  assert.deepEqual(currentIds(), [replacement.id]);
  assert.equal(academicRestoreTarget(db, ws, getAcademicImport(db, ws, original.id)), replacement.id);
  assert.throws(() => restoreAcademicImport(db, ws, original.id, null), { code: 'academic_restore_conflict' });
  const latest = await create('third', '4');
  assert.throws(() => restoreAcademicImport(db, ws, original.id, null, null, replacement.id),
    { code: 'academic_restore_conflict' });
  assert.deepEqual(currentIds(), [latest.id]);
  restoreAcademicImport(db, ws, original.id, null, null, latest.id);
  assert.deepEqual(currentIds(), [original.id]);
  assert.deepEqual(db.foreignKeyCheck(), []);
});

async function addScan(env, id, blocks, format) {
  const { database, workspace, root } = env;
  const content = blocks.map(b => b.text).join('\n');
  const documentId = await addCsv(database, workspace.id, root, id, content);
  const documentVersionId = `${id}_version`;
  database.run('UPDATE document_versions SET detected_format = ?, extracted_text = ? WHERE id = ?',
    format, content, documentVersionId);
  replaceDocumentBlocks(database, { documentVersionId, blocks, extractor: 'test', version: '1' });
  return documentId;
}

test('скан с пропусками опирается на координаты слов Tesseract и подтверждённые правки', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws } } = env;
  // Locations sampled from a 250 dpi scan with one empty grade in each row.
  const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'];
  const lines = [
    [['Ведомость', 94, 293], ['группы', 810, 193], ['312', 1026, 93]],
    [['Дисциплина:', 92, 288], ['Метеорология', 403, 317]],
    [['ФИО', 123, 97], ['Тема', 929, 108], ['1', 1059, 18], ['Тема', 1179, 108], ['2', 1307, 20],
      ['Тема', 1429, 108], ['3', 1557, 21], ['Тема', 1679, 108], ['4', 1806, 23]],
    [['Иванов', 124, 157], ['Сергей', 299, 155], ['5', 994, 21], ['4', 1243, 23], ['3', 1744, 21]],
    [['Петрова', 124, 182], ['Анна', 323, 108], ['4', 993, 23], ['5', 1494, 21], ['4', 1743, 23]],
    [['Соколов', 122, 183], ['Илья', 325, 103], ['5', 1244, 21], ['4', 1493, 23], ['5', 1744, 21]],
    [['Смирнова', 122, 218], ['Ольга', 360, 130], ['3', 994, 21], ['4', 1243, 23], ['5', 1494, 21]]
  ];
  lines.forEach((r, i) => r.forEach(([text, x, width], j) => {
    tsv.push([5, 1, 1, 1, i + 1, j + 1, x, 86 + i * 120, width, 32, 95, text].join('\t'));
  }));
  const result = parseTesseractTsv(tsv.join('\n'), { page: 3 });
  const documentId = await addScan(env, 'scan', result.blocks, 'image');
  const analyze = () => analyzeAcademicPerformance(db, ws, documentId);
  const analysis = await analyze();
  const [sheet] = analysis.sheets;
  assert.equal(sheet.disciplineName, 'Метеорология');
  assert.equal(analysis.metadata.groupCode.preferred.value, '312');
  assert.deepEqual(sheet.preview.map(row => row.grades.map(g => g.value)), [
    ['5', '4', '', '3'], ['4', '', '5', '4'], ['', '5', '4', '5'], ['3', '4', '5', '']
  ]);
  const input = { documentId, idempotencyKey: 'image', profile: { ...sheet, sheetName: sheet.name },
    sourceRevision: analysis.source.revision, metadata: manualMetadata() };
  const { revision, versionId } = correctionSource(db, ws, documentId);
  saveOcrCorrection(db, ws, documentId, { revision, versionId, line: 4, text: 'Иванов Сергей 5 4 4' });
  await assert.rejects(importAcademicPerformance(db, ws, input), { code: 'academic_scan_changed' });
  const updated = await analyze();
  const run = await importAcademicPerformance(db, ws, { ...input, sourceRevision: updated.source.revision });
  assert.equal(run.accepted_cells, 12);
  const items = academicDisciplineDetails(db, ws, run.id, run.summary[0].discipline_id).items;
  const last = items.find(c => c.cell_address === 'E4');
  assert.equal(last.raw_value, '4');
  assert.equal(last.locator.page, 3);
  assert.equal(last.locator.geometry.x, 1744);
  assert.equal(last.locator.origin, 'ocr_line');
  assert.equal(last.locator.corrected, true);
  assert.equal(items.find(c => c.cell_address === 'D4').locator.page, 3);
  assert.equal(items.filter(c => c.status === 'empty').length, 4);
});

test('текстовый слой PDF сохраняет пустые ячейки, нечёткие границы не позволяют смещать значения', async t => {
  const env = await fixture();
  t.after(() => closeFixture(env));
  const { database: db, workspace: { id: ws } } = env;
  const rows = values => values.map((text, i) => ({
    type: 'pdf_line', text, locator: { kind: 'pdf_bbox', line: i + 1, page: 1 }
  }));
  const header = 'ФИО|Тема 1|Тема 2|Тема 3';
  const ok = await addScan(env, 'pdf-ready', rows([header, 'Лебедева Анна|5||3']), 'pdf');
  const [sheet] = (await analyzeAcademicPerformance(db, ws, ok)).sheets;
  assert.deepEqual(sheet.preview[0].grades.map(g => g.value), ['5', '', '3']);
  const bad = await addScan(env, 'pdf-bad', rows([header, 'Лебедева Анна|5|3']), 'pdf');
  await assert.rejects(analyzeAcademicPerformance(db, ws, bad), { code: 'academic_scan_unreadable', status: 422 });
  const word = (x, y, content) => `<line><word xMin="${x}" yMin="${y}" xMax="${x + 30}" yMax="${y + 10}">${content}</word></line>`;
  const pdf = pdfBboxHtmlToBlocks(`<page width="350" height="450">
    ${word(10, 20, 'ФИО')}${word(10, 45, 'Иванов')}${word(130, 20, 'Тема 1')}${word(240, 20, 'Тема 2')}${word(240, 45, '5')}
  </page>`);
  const poppler = await addScan(env, 'pdf-grid', pdf, 'pdf');
  const parsed = await analyzeAcademicPerformance(db, ws, poppler);
  assert.deepEqual(parsed.sheets[0].preview[0].grades.map(g => g.value), ['', '5']);
  assert.equal(parsed.cellOptions.find(c => c.cell === 'C2').locator.geometry.x, 240);
});

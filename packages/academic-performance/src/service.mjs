import { assertObjectAccess } from '../../access-control/src/service.mjs';
import { canManageDocument } from '../../lifecycle/src/service.mjs';
import { suggestAcademicLayout } from '../../ai/src/academic-layout.mjs';
import { analyzeSheet, labelTopics, studentName as readStudentName, nonStudentRow } from './layout.mjs';
import { readScanTables, unreadableScan } from './scans.mjs';
import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import {
  cellOptions,
  cellsFromRow,
  clean,
  columnLetters,
  findCell,
  findTable,
  normalized,
  parseCellAddress,
  readTables as readStructuredTables,
  rowsAfter
} from './table.mjs';

const GRADE_CATEGORIES = Object.freeze({
  5: 'excellent',
  4: 'good',
  3: 'satisfactory',
  2: 'unsatisfactory'
});

const METADATA_KEYS = ['groupCode', 'academicYear', 'semester'];

function problem(code, message, status = 400, details = undefined) {
  throw new AppError(code, message, status, details);
}

function text(value, max = 2000) {
  const result = clean(value);
  return result ? result.slice(0, max) : null;
}

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function normalizedName(value) {
  return clean(value)
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/gu, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function normalizedGroupKey(value) {
  return clean(value)
    .toLocaleUpperCase('ru-RU')
    .replace(/Ё/gu, 'Е')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function sourceRow(database, workspaceId, documentId) {
  return database.get(`
    SELECT d.id AS document_id, d.workspace_id, d.lifecycle_status, d.title, dv.id AS version_id, dv.original_name,
      dv.detected_format, dv.processing_status, fb.storage_path, fb.sha256
    FROM documents d
    JOIN document_versions dv ON dv.id = d.current_version_id
    JOIN file_blobs fb ON fb.sha256 = dv.blob_sha256
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, documentId) || null;
}

function validateSource(source) {
  if (!source) problem('academic_document_not_found', 'Ведомость не найдена.', 404);
  if (source.lifecycle_status !== 'active') problem('academic_source_inactive', 'Сначала восстановите исходный документ.', 409);
  if (!['processed', 'needs_review'].includes(source.processing_status)) {
    problem('academic_document_not_ready', 'Дождитесь завершения обработки ведомости.', 409, {
      status: source.processing_status
    });
  }
  const format = clean(source.detected_format || source.original_name?.split('.').at(-1)).toLowerCase();
  const extension = clean(source.original_name?.split('.').at(-1)).toLowerCase();
  if (!['xlsx', 'ods', 'csv', 'text', 'docx', 'odt', 'pdf', 'image'].includes(format) && !['csv', 'txt'].includes(extension)) {
    problem('academic_format_unsupported', 'Поддерживаются XLSX, ODS, CSV, таблицы DOCX и ODT, PDF и изображения.', 400, {
      format,
      originalName: source.original_name
    });
  }
}

export function normalizeGrade(value) {
  const raw = clean(value);
  if (!raw || /^[—–-]+$/u.test(raw)) {
    return {
      kind: 'empty',
      raw,
      category: null,
      numericValue: null,
      rule: raw ? 'empty_marker' : 'empty'
    };
  }
  const candidate = raw
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/gu, 'е')
    .replace(/[«»"']/gu, '')
    .replace(/[.,]0+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const compact = candidate.replace(/[\s/._-]+/gu, '');
  const numeric = candidate.match(/^[2-5](?:[.,]0+)?$/u)?.[0]?.[0];
  if (numeric) {
    const number = Number(numeric);
    return {
      kind: 'accepted',
      raw,
      category: GRADE_CATEGORIES[number],
      numericValue: number,
      rule: `numeric_${number}`
    };
  }

  const aliases = [
    ['excellent', 5, ['отлично', 'отл', 'отличная']],
    ['good', 4, ['хорошо', 'хор', 'хорошая']],
    ['satisfactory', 3, ['удовлетворительно', 'удовл', 'удовлетворительная']],
    ['unsatisfactory', 2, ['неудовлетворительно', 'неуд', 'неудовлетворительная']]
  ];
  for (const [category, numericValue, values] of aliases) {
    if (values.some((alias) => compact === alias.replace(/[\s/._-]+/gu, ''))) {
      return { kind: 'accepted', raw, category, numericValue, rule: `text_${category}` };
    }
  }

  const notAttested = [
    'н/а', 'н а', 'н.а.', 'н/атт', 'н атт', 'не аттестован', 'не аттестована',
    'неаттестован', 'неаттестована', 'не аттестация', 'неаттестация',
    'нет аттестации', 'не зачтено', 'незачтено', 'незачет', 'незачёт',
    'не допущен', 'не допущена', 'недопущен', 'недопущена',
    'неявка', 'не явился', 'не явилась'
  ];
  if (notAttested.some((alias) => compact === alias.replace(/ё/gu, 'е').replace(/[\s/._-]+/gu, ''))) {
    return {
      kind: 'accepted',
      raw,
      category: 'not_attested',
      numericValue: null,
      rule: 'text_not_attested'
    };
  }

  return {
    kind: 'review',
    raw,
    category: 'unknown',
    numericValue: null,
    rule: 'unrecognized',
    message: `Значение «${raw}» не распознано как оценка.`
  };
}

function normalizeGroupCode(value) {
  const raw = clean(value);
  if (!raw) problem('academic_group_required', 'Укажите учебную группу.');
  const labeled = raw.match(/(?:учебн(?:ая|ой)\s+)?групп(?:а|ы|е|у)?\s*[:№#-]?\s*(.+)$/iu)?.[1];
  const candidate = clean(labeled || raw)
    .toLocaleUpperCase('ru-RU')
    .replace(/Ё/gu, 'Е')
    .replace(/[–—]/gu, '-')
    .replace(/\s*[-/]\s*/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/^[№#:\s-]+|[,:;\s]+$/gu, '');
  if (!candidate || candidate.length > 100 || !/[\p{L}\p{N}]/u.test(candidate)) {
    problem('academic_group_invalid', 'Не удалось определить номер учебной группы.', 400, { value });
  }
  return { value: candidate, rule: labeled ? 'label_group' : 'group_value' };
}

function normalizeAcademicYear(value) {
  const raw = clean(value);
  const pair = raw.match(/((?:19|20|21)\d{2})\s*[/–—-]\s*((?:19|20|21)\d{2})/u);
  if (pair && Number(pair[2]) === Number(pair[1]) + 1) {
    return { value: `${pair[1]}/${pair[2]}`, rule: 'academic_year_pair' };
  }
  const single = raw.match(/(?:^|\D)((?:19|20|21)\d{2})(?:\D|$)/u)?.[1];
  if (single) {
    return { value: `${single}/${Number(single) + 1}`, rule: 'academic_year_start' };
  }
  problem('academic_year_invalid', 'Укажите учебный год в формате 2026/2027.', 400, { value });
}

function normalizeSemester(value) {
  const raw = clean(value).toLocaleLowerCase('ru-RU');
  const numeric = raw.match(/(?:^|\D)([12])(?:\D|$)/u)?.[1];
  if (numeric) return { value: Number(numeric), rule: 'semester_number' };
  const roman = raw.match(/(?:^|\s)(ii|i)(?:\s|$)/iu)?.[1]?.toLowerCase();
  if (roman) return { value: roman === 'ii' ? 2 : 1, rule: 'semester_roman' };
  problem('academic_semester_invalid', 'Укажите первый или второй семестр.', 400, { value });
}

function normalizeMetadataValue(fieldKey, value) {
  if (fieldKey === 'groupCode') return normalizeGroupCode(value);
  if (fieldKey === 'academicYear') return normalizeAcademicYear(value);
  if (fieldKey === 'semester') return normalizeSemester(value);
  problem('academic_metadata_field_invalid', 'Неизвестное метаполе ведомости.', 400, { fieldKey });
}

function aliasMatch(value, aliases) {
  const candidate = normalized(value);
  return aliases.some((alias) => {
    const expected = normalized(alias);
    return candidate === expected || candidate.includes(expected);
  });
}

function candidateFromCell(fieldKey, cell, { labeled = false, confidence = 60 } = {}) {
  try {
    if (fieldKey === 'groupCode' && (!/\d/u.test(cell.text) || /(?:год|семестр|тема|дисциплин)/iu.test(cell.text))) return null;
    const normalizedValue = normalizeMetadataValue(fieldKey, cell.text);
    return {
      fieldKey,
      value: normalizedValue.value,
      rawValue: cell.text,
      sourceKind: 'cell',
      sheetName: cell.sheetName,
      cell: cell.cell,
      row: cell.row,
      column: cell.column,
      locator: cell.locator,
      normalizationRule: normalizedValue.rule,
      confidence: labeled ? Math.max(confidence, 90) : confidence
    };
  } catch {
    return null;
  }
}

function metadataCandidates(tables) {
  const result = { groupCode: [], academicYear: [], semester: [] };
  const labels = {
    groupCode: ['группа', 'группы', 'учебная группа', 'номер группы', 'код группы'],
    academicYear: ['учебный год', 'академический год'],
    semester: ['семестр']
  };
  const seen = new Set();
  const add = (candidate) => {
    if (!candidate) return;
    const key = `${candidate.fieldKey}:${candidate.sheetName}:${candidate.cell}:${candidate.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    result[candidate.fieldKey].push(candidate);
  };

  for (const table of tables) {
    const orderedRows = [...table.rows.entries()].sort(([left], [right]) => left - right);
    for (const [rowNo, row] of orderedRows) {
      if (rowNo > 40) continue;
      for (const cell of cellsFromRow(row)) {
        const labelFields = METADATA_KEYS.filter((fieldKey) => aliasMatch(cell.text, labels[fieldKey]));
        for (const fieldKey of labelFields) {
          add(candidateFromCell(fieldKey, cell, { labeled: true, confidence: 94 }));
          const next = row.get(cell.column + 1);
          if (next) add(candidateFromCell(fieldKey, next, { labeled: true, confidence: 100 }));
          const below = table.rows.get(rowNo + 1)?.get(cell.column);
          if (below) add(candidateFromCell(fieldKey, below, { labeled: true, confidence: 92 }));
        }
        if (rowNo <= 16) {
          if (/(?:19|20|21)\d{2}\s*[/–—-]\s*(?:19|20|21)\d{2}/u.test(cell.text)) {
            add(candidateFromCell('academicYear', cell, { confidence: 78 }));
          }
          if (/семестр/iu.test(cell.text)) add(candidateFromCell('semester', cell, { confidence: 76 }));
          if (/[\p{L}]{1,12}[\s-]?\d{1,4}/u.test(cell.text) && !/семестр|курс|год/iu.test(cell.text)) {
            add(candidateFromCell('groupCode', cell, { confidence: 52 }));
          }
        }
      }
    }
  }

  for (const key of METADATA_KEYS) {
    result[key].sort((left, right) => right.confidence - left.confidence
      || left.sheetName.localeCompare(right.sheetName, 'ru')
      || left.row - right.row);
  }
  return result;
}

function readTables(database, source) {
  return ['pdf', 'image'].includes(source.detected_format)
    ? readScanTables(database, source) : readStructuredTables(database, source);
}

export async function analyzeAcademicPerformance(database, workspaceId, documentId, config = {}) {
  const source = sourceRow(database, workspaceId, documentId);
  validateSource(source);
  const tables = await readTables(database, source);
  const isGrade = value => normalizeGrade(value).kind === 'accepted';
  const sheets = tables.map(table => ({ ...analyzeSheet(table, isGrade), modelStatus: 'disabled' }));
  const preferred = sheets.filter(s => s.ready)
    .sort((left, right) => right.score - left.score || right.disciplines.length - left.disciplines.length)[0];
  const index = preferred ? sheets.indexOf(preferred) : 0;
  if (tables[index]) {
    const result = await suggestAcademicLayout(tables[index], sheets[index], config);
    if (result.answer) {
      const suggestion = analyzeSheet(tables[index], isGrade, result.answer);
      if (suggestion.ready) sheets[index] = suggestion;
      else result.modelStatus = 'invalid';
    }
    sheets[index].modelStatus = result.modelStatus;
  }
  if (tables[index]?.revision && !sheets[index].ready) unreadableScan();
  const candidates = metadataCandidates(tables);
  return {
    source: {
      documentId: source.document_id, versionId: source.version_id, originalName: source.original_name,
      format: source.detected_format, sha256: source.sha256, revision: tables[index]?.revision
    },
    ready: Boolean(sheets[index]?.ready),
    preferredSheet: sheets[index]?.ready ? sheets[index].name : null,
    sheets,
    metadata: Object.fromEntries(METADATA_KEYS.map((fieldKey) => [fieldKey, {
      preferred: candidates[fieldKey][0] || null,
      candidates: candidates[fieldKey]
    }])),
    cellOptions: cellOptions(tables)
  };
}

function validateProfile(input = {}) {
  const mode = input.mode === 'topics' || (!input.mode && input.disciplineName) ? 'topics' : 'disciplines';
  const studentColumn = Number(input.studentColumn ?? input.studentColumns?.[0]);
  const studentColumns = [...new Set([studentColumn, ...(Array.isArray(input.studentColumns)
    ? input.studentColumns.map(Number) : [])])];
  const profile = {
    sheetName: text(input.sheetName, 300),
    headerRow: Number(input.headerRow),
    firstDataRow: Number(input.firstDataRow ?? Number(input.headerRow) + 1),
    studentColumn, studentColumns, mode,
    disciplineName: mode === 'topics' ? text(input.disciplineName, 300) : null,
    disciplines: []
  };
  if (!profile.sheetName) problem('academic_sheet_required', 'Выберите лист с оценками.');
  if (!Number.isInteger(profile.headerRow) || profile.headerRow < 1 ||
      !Number.isInteger(profile.firstDataRow) || profile.firstDataRow <= profile.headerRow) {
    problem('academic_header_row_invalid', 'Укажите строку заголовков перед первым студентом.');
  }
  if (studentColumns.length > 3 || studentColumns.some(col => !Number.isInteger(col) || col < 1)) {
    problem('academic_student_column_invalid', 'Выберите колонку со студентами.');
  }
  if (mode === 'topics' && !normalizedName(profile.disciplineName)) {
    problem('academic_subject_required', 'Укажите дисциплину ведомости.');
  }
  const columns = new Set(studentColumns);
  for (const item of Array.isArray(input.disciplines) ? input.disciplines : []) {
    const column = Number(item?.column);
    const name = text(item?.name, 500);
    if (!Number.isInteger(column) || column < 1 || !name || columns.has(column)) continue;
    columns.add(column);
    profile.disciplines.push({ column, name });
  }
  if (!profile.disciplines.length) problem('academic_disciplines_required', 'Выберите хотя бы одну колонку с оценками.');
  profile.disciplines.sort((a, b) => a.column - b.column);
  if (mode === 'topics') profile.disciplines = labelTopics(profile.disciplines);
  return profile;
}

function validateCorrections(input, table, profile) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    problem('academic_correction_invalid', 'Укажите исправленные значения ячеек.');
  }
  const corrections = {};
  const allowed = new Set([profile.studentColumn, ...profile.disciplines.map(item => item.column)]);
  for (const [address, value] of Object.entries(input)) {
    const parsed = parseCellAddress(address);
    if (!parsed || !allowed.has(parsed.column) || !table.rows.has(parsed.row) || parsed.row < profile.firstDataRow ||
      typeof value !== 'string' || value.length > 500 || (parsed.column === profile.studentColumn && !normalizedName(value))) {
      problem('academic_correction_invalid', 'Проверьте столбцы и адрес исправленной ячейки.', 400, { cell: address });
    }
    corrections[parsed.cell] = clean(value);
  }
  return corrections;
}

function resolveMetadataBinding(tables, fieldKey, input = {}) {
  const mode = input.mode === 'cell' ? 'cell' : input.mode === 'manual' ? 'manual' : null;
  if (!mode) problem('academic_metadata_mode_required', 'Выберите источник метаполя.', 400, { fieldKey });
  let rawValue;
  let locator;
  if (mode === 'cell') {
    const sheetName = text(input.sheetName, 300);
    const cellAddress = text(input.cell, 30)?.toUpperCase();
    if (!sheetName || !cellAddress) {
      problem('academic_metadata_cell_required', 'Укажите лист и ячейку метаполя.', 400, { fieldKey });
    }
    const cell = findCell(tables, sheetName, cellAddress);
    if (!cell || !cell.text) {
      problem('academic_metadata_cell_empty', 'В выбранной ячейке нет значения.', 400, {
        fieldKey,
        sheetName,
        cell: cellAddress
      });
    }
    rawValue = cell.text;
    locator = cell.locator;
  } else {
    rawValue = text(input.value, 500);
    if (!rawValue) problem('academic_metadata_manual_required', 'Введите значение метаполя.', 400, { fieldKey });
    locator = { kind: 'manual_academic_metadata', field: fieldKey };
  }
  const normalizedValue = normalizeMetadataValue(fieldKey, rawValue);
  return {
    fieldKey,
    value: normalizedValue.value,
    rawValue,
    sourceKind: mode,
    locator,
    normalizationRule: normalizedValue.rule
  };
}

function resolveMetadata(tables, input = {}) {
  return Object.fromEntries(METADATA_KEYS.map((fieldKey) => [
    fieldKey,
    resolveMetadataBinding(tables, fieldKey, input[fieldKey])
  ]));
}

function ensureGroup(database, workspaceId, code, now) {
  const key = normalizedGroupKey(code);
  const existing = database.get(
    'SELECT * FROM academic_groups WHERE workspace_id = ? AND normalized_code = ?',
    workspaceId,
    key
  );
  if (existing) return existing;
  const id = newId('acgroup');
  database.run(`
    INSERT INTO academic_groups(id, workspace_id, code, normalized_code, name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, id, workspaceId, code, key, code, now, now);
  return database.get('SELECT * FROM academic_groups WHERE id = ?', id);
}

function ensurePeriod(database, workspaceId, academicYear, semester, now) {
  const existing = database.get(`
    SELECT * FROM academic_periods
    WHERE workspace_id = ? AND academic_year = ? AND semester = ?
  `, workspaceId, academicYear, semester);
  if (existing) return existing;
  const id = newId('acperiod');
  database.run(`
    INSERT INTO academic_periods(id, workspace_id, academic_year, semester, created_at)
    VALUES (?, ?, ?, ?, ?)
  `, id, workspaceId, academicYear, semester, now);
  return database.get('SELECT * FROM academic_periods WHERE id = ?', id);
}

function ensureDiscipline(database, workspaceId, name, now) {
  const key = normalizedName(name);
  const existing = database.get(`
    SELECT * FROM academic_disciplines WHERE workspace_id = ? AND normalized_name = ?
  `, workspaceId, key);
  if (existing) return existing;
  const id = newId('acdisc');
  database.run(`
    INSERT INTO academic_disciplines(id, workspace_id, name, normalized_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `, id, workspaceId, name, key, now, now);
  return database.get('SELECT * FROM academic_disciplines WHERE id = ?', id);
}

function ensureMembership(database, {
  workspaceId,
  groupId,
  periodId,
  studentName,
  sourceVersionId,
  locator,
  now
}) {
  const displayName = text(studentName, 500);
  const sourceKey = normalizedName(displayName);
  if (!displayName || !sourceKey) problem('academic_student_name_required', 'В строке не указано имя студента.');
  const existing = database.get(`
    SELECT agm.*, ast.display_name
    FROM academic_group_memberships agm
    JOIN academic_students ast ON ast.id = agm.student_id
    WHERE agm.group_id = ? AND agm.period_id = ? AND agm.source_student_key = ?
  `, groupId, periodId, sourceKey);
  if (existing) return existing;
  const studentId = newId('acstudent');
  database.run(`
    INSERT INTO academic_students(id, workspace_id, display_name, normalized_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `, studentId, workspaceId, displayName, sourceKey, now, now);
  const membershipId = newId('acmember');
  database.run(`
    INSERT INTO academic_group_memberships(
      id, workspace_id, group_id, period_id, student_id, source_student_key,
      source_document_version_id, source_locator_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, membershipId, workspaceId, groupId, periodId, studentId, sourceKey,
  sourceVersionId, JSON.stringify(locator || {}), now);
  return database.get(`
    SELECT agm.*, ast.display_name
    FROM academic_group_memberships agm
    JOIN academic_students ast ON ast.id = agm.student_id
    WHERE agm.id = ?
  `, membershipId);
}

function insertIssue(database, importId, issue, now) {
  database.run(`
    INSERT INTO academic_grade_import_issues(
      id, import_id, code, message, sheet_name, cell_address, row_no, column_no,
      raw_value, source_locator_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, newId('acissue'), importId, issue.code, issue.message, issue.sheetName || null,
  issue.cellAddress || null, issue.rowNo || null, issue.columnNo || null,
  issue.rawValue || null, JSON.stringify(issue.locator || {}), now);
}

function importCounts(database, importId) {
  return {
    accepted: Number(database.get(`
      SELECT COUNT(*) AS n FROM academic_grade_records WHERE import_id = ? AND status = 'accepted'
    `, importId)?.n || 0),
    review: Number(database.get(`
      SELECT COUNT(*) AS n FROM academic_grade_records WHERE import_id = ? AND status = 'needs_review'
    `, importId)?.n || 0),
    issues: Number(database.get(`
      SELECT COUNT(*) AS n FROM academic_grade_import_issues WHERE import_id = ?
    `, importId)?.n || 0),
    students: Number(database.get(`
      SELECT COUNT(*) AS n FROM academic_grade_import_students WHERE import_id = ?
    `, importId)?.n || 0)
  };
}

function processRows(database, context) {
  const {
    workspaceId,
    source,
    profile,
    table,
    group,
    period,
    disciplines,
    importId,
    corrections,
    now
  } = context;
  let emptyCells = 0;

  for (const [rowNo, row] of rowsAfter(table, profile.firstDataRow - 1)) {
    if (nonStudentRow(row, profile)) continue;
    const studentCell = row.get(profile.studentColumn) || null;
    const studentCells = profile.studentColumns.map(column => `${columnLetters(column)}${rowNo}`);
    const originalName = readStudentName(row, profile.studentColumns);
    const studentName = corrections[studentCells[0]] ?? originalName;
    const studentLocator = {
      ...(studentCell?.locator || { kind: 'academic_student_cell', sheet: table.name, row: rowNo,
        column: profile.studentColumn, cell: studentCells[0] }),
      cells: studentCells, originalName
    };
    const nonemptyGrades = profile.disciplines.some((discipline) => clean(row.get(discipline.column)?.text));
    if (!studentName && !nonemptyGrades) continue;
    if (!studentName) {
      database.transaction(() => insertIssue(database, importId, {
        code: 'student_name_missing',
        message: 'В строке есть оценки, но не указано имя студента.',
        sheetName: table.name,
        rowNo,
        locator: { kind: 'academic_row', sheet: table.name, row: rowNo }
      }, now));
      continue;
    }

    let membership;
    try {
      database.transaction(() => {
        const fallbackCell = `${columnLetters(profile.studentColumn)}${rowNo}`;
        membership = ensureMembership(database, {
          workspaceId,
          groupId: group.id,
          periodId: period.id,
          studentName,
          sourceVersionId: source.version_id,
          locator: studentLocator,
          now
        });
        database.run(`
          INSERT INTO academic_grade_import_students(
            id, import_id, membership_id, sheet_name, row_no, student_cell_address,
            source_locator_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, newId('acrunstudent'), importId, membership.id, table.name, rowNo,
        studentCell?.cell || fallbackCell, JSON.stringify(studentLocator), now);
      });
    } catch (error) {
      database.transaction(() => insertIssue(database, importId, {
        code: /UNIQUE constraint failed/u.test(String(error?.message || error))
          ? 'duplicate_student_row'
          : 'student_row_failed',
        message: /UNIQUE constraint failed/u.test(String(error?.message || error))
          ? `Студент «${studentName}» встречается в ведомости повторно.`
          : `Не удалось обработать студента «${studentName}».`,
        sheetName: table.name,
        cellAddress: studentCell?.cell || `${columnLetters(profile.studentColumn)}${rowNo}`,
        rowNo,
        columnNo: profile.studentColumn,
        rawValue: studentName,
        locator: studentCell?.locator || {}
      }, now));
      continue;
    }

    for (const discipline of profile.disciplines) {
      const cell = row.get(discipline.column) || {
        text: '',
        row: rowNo,
        column: discipline.column,
        cell: `${columnLetters(discipline.column)}${rowNo}`,
        locator: {
          kind: 'academic_empty_cell',
          page: studentLocator.page,
          origin: studentLocator.origin,
          sheet: table.name,
          row: rowNo,
          column: discipline.column,
          cell: `${columnLetters(discipline.column)}${rowNo}`
        }
      };
      const corrected = corrections[cell.cell] ?? null;
      const grade = normalizeGrade(corrected ?? cell.text);
      if (grade.kind === 'empty') {
        emptyCells += 1;
        continue;
      }
      try {
        database.transaction(() => database.run(`
          INSERT INTO academic_grade_records(
            id, workspace_id, import_id, membership_id, discipline_id, raw_value,
            grade_category, numeric_value, normalization_rule, status, review_message,
            sheet_name, cell_address, row_no, column_no, source_locator_json, created_at, corrected_value
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, newId('acgrade'), workspaceId, importId, membership.id,
        disciplines.get(discipline.column).id, cell.text, grade.category, grade.numericValue,
        grade.rule, grade.kind === 'review' ? 'needs_review' : 'accepted', grade.message || null,
        table.name, cell.cell, rowNo, discipline.column, JSON.stringify(cell.locator || {}), now, corrected));
      } catch (error) {
        database.transaction(() => insertIssue(database, importId, {
          code: /UNIQUE constraint failed/u.test(String(error?.message || error))
            ? 'duplicate_grade'
            : 'grade_cell_failed',
          message: 'Не удалось сохранить значение этой ячейки.',
          sheetName: table.name,
          cellAddress: cell.cell,
          rowNo,
          columnNo: discipline.column,
          rawValue: cell.text,
          locator: cell.locator
        }, now));
      }
    }
  }

  const counts = importCounts(database, importId);
  if (!counts.students) problem('academic_students_missing', 'Не найдено ни одного студента. Проверьте столбцы ФИО и строку заголовка.');
  const processingStatus = counts.review || counts.issues ? 'completed_with_review' : 'completed';
  const completedAt = new Date().toISOString();
  database.transaction(() => {
    database.run(`
      UPDATE academic_grade_imports
      SET processing_status = ?, lifecycle_status = 'active', is_current = 1,
        total_students = ?, accepted_cells = ?, review_cells = ?, empty_cells = ?,
        issue_count = ?, updated_at = ?, completed_at = ?, error_message = NULL
      WHERE id = ?
    `, processingStatus, counts.students, counts.accepted, counts.review, emptyCells,
    counts.issues, completedAt, completedAt, importId);
  });
}

function metadataRows(database, importId) {
  return database.all(`
    SELECT field_key, normalized_value, raw_value, source_kind,
      source_locator_json, normalization_rule
    FROM academic_grade_import_metadata
    WHERE import_id = ? ORDER BY field_key
  `, importId).map((item) => ({
    fieldKey: item.field_key,
    value: item.field_key === 'semester' ? Number(item.normalized_value) : item.normalized_value,
    rawValue: item.raw_value,
    sourceKind: item.source_kind,
    locator: parseJson(item.source_locator_json),
    normalizationRule: item.normalization_rule
  }));
}

export function academicSummary(database, workspaceId, importIds) {
  const ids = Array.isArray(importIds) ? importIds.filter(Boolean) : [importIds].filter(Boolean);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return database.all(`
    SELECT agi.id AS import_id, ad.id AS discipline_id, ad.name AS discipline,
      ag.code AS group_code, ap.academic_year, ap.semester,
      COUNT(DISTINCT agr.membership_id) AS students_with_values,
      COUNT(DISTINCT CASE WHEN agid.topic_name IS NOT NULL THEN agid.source_column END) AS topic_count,
      SUM(agr.grade_category = 'excellent') AS excellent,
      SUM(agr.grade_category = 'good') AS good,
      SUM(agr.grade_category = 'satisfactory') AS satisfactory,
      SUM(agr.grade_category = 'unsatisfactory') AS unsatisfactory,
      SUM(agr.grade_category = 'not_attested') AS not_attested,
      SUM(agr.grade_category = 'unknown') AS needs_review,
      COUNT(agr.id) AS recorded_values,
      ROUND(AVG(agr.numeric_value), 2) AS average_grade
    FROM academic_grade_imports agi
    JOIN academic_groups ag ON ag.id = agi.group_id
    JOIN academic_periods ap ON ap.id = agi.period_id
    JOIN academic_grade_import_disciplines agid ON agid.import_id = agi.id
    JOIN academic_disciplines ad ON ad.id = agid.discipline_id
    LEFT JOIN academic_grade_records agr
      ON agr.import_id = agi.id AND agr.discipline_id = ad.id AND agr.column_no = agid.source_column
    WHERE agi.workspace_id = ? AND agi.id IN (${placeholders})
    GROUP BY agi.id, ad.id, ad.name, ag.code, ap.academic_year, ap.semester
    ORDER BY CAST(substr(ap.academic_year, 1, 4) AS INTEGER) DESC,
      ap.semester, ag.code COLLATE NOCASE, MIN(agid.source_column)
  `, workspaceId, ...ids).map((row) => ({
    ...row,
    semester: Number(row.semester),
    students_with_values: Number(row.students_with_values || 0),
    excellent: Number(row.excellent || 0),
    good: Number(row.good || 0),
    satisfactory: Number(row.satisfactory || 0),
    unsatisfactory: Number(row.unsatisfactory || 0),
    not_attested: Number(row.not_attested || 0),
    needs_review: Number(row.needs_review || 0),
    recorded_values: Number(row.recorded_values || 0),
    average_grade: row.average_grade === null ? null : Number(row.average_grade)
  }));
}

export function getAcademicImport(database, workspaceId, importId) {
  const row = database.get(`
    SELECT agi.*, ag.code AS group_code, ag.name AS group_name,
      ap.academic_year, ap.semester,
      dv.document_id AS source_document_id, dv.original_name, doc.lifecycle_status AS source_lifecycle_status,
      fb.sha256 AS source_sha256
    FROM academic_grade_imports agi
    JOIN academic_groups ag ON ag.id = agi.group_id
    JOIN academic_periods ap ON ap.id = agi.period_id
    JOIN document_versions dv ON dv.id = agi.source_document_version_id
    JOIN file_blobs fb ON fb.sha256 = dv.blob_sha256
    JOIN documents doc ON doc.id = dv.document_id
    WHERE agi.workspace_id = ? AND agi.id = ?
  `, workspaceId, importId);
  if (!row) return null;
  return {
    ...row,
    semester: Number(row.semester),
    is_current: Boolean(row.is_current),
    profile: parseJson(row.profile_json),
    metadata: metadataRows(database, importId),
    summary: academicSummary(database, workspaceId, importId),
    issues: database.all(`
      SELECT * FROM academic_grade_import_issues
      WHERE import_id = ? ORDER BY row_no, column_no, created_at
    `, importId).map((item) => ({ ...item, locator: parseJson(item.source_locator_json) }))
  };
}

export function listAcademicImports(database, workspaceId, {
  includeHistory = false,
  academicYear = null,
  semester = null,
  groupCode = null,
  limit = 500
} = {}) {
  const clauses = ['agi.workspace_id = ?', "doc.lifecycle_status = 'active'"];
  const params = [workspaceId];
  if (!includeHistory) clauses.push("agi.lifecycle_status = 'active'", 'agi.is_current = 1');
  if (academicYear) {
    clauses.push('ap.academic_year = ?');
    params.push(academicYear);
  }
  if (semester) {
    clauses.push('ap.semester = ?');
    params.push(Number(semester));
  }
  if (groupCode) {
    clauses.push('ag.normalized_code = ?');
    params.push(normalizedGroupKey(groupCode));
  }
  params.push(Math.max(1, Math.min(1000, Number(limit) || 500)));
  const ids = database.all(`
    SELECT agi.id
    FROM academic_grade_imports agi
    JOIN document_versions dv ON dv.id = agi.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id
    JOIN academic_groups ag ON ag.id = agi.group_id
    JOIN academic_periods ap ON ap.id = agi.period_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY CAST(substr(ap.academic_year, 1, 4) AS INTEGER) DESC,
      ap.semester, ag.code COLLATE NOCASE, agi.created_at DESC
    LIMIT ?
  `, ...params);
  return ids.map((item) => getAcademicImport(database, workspaceId, item.id));
}

export function academicHierarchy(runs) {
  const years = new Map();
  for (const run of runs) {
    if (!years.has(run.academic_year)) years.set(run.academic_year, new Map());
    const semesters = years.get(run.academic_year);
    if (!semesters.has(run.semester)) semesters.set(run.semester, []);
    semesters.get(run.semester).push({
      importId: run.id,
      groupCode: run.group_code,
      groupName: run.group_name,
      status: run.processing_status,
      totalStudents: run.total_students,
      disciplineCount: run.discipline_count,
      disciplineName: run.discipline_name,
      reviewCount: run.review_cells + run.issue_count,
      sourceName: run.source_name
    });
  }
  return [...years.entries()]
    .sort(([left], [right]) => Number(right.slice(0, 4)) - Number(left.slice(0, 4)))
    .map(([academicYear, semesters]) => ({
      academicYear,
      semesters: [...semesters.entries()]
        .sort(([left], [right]) => left - right)
        .map(([semester, groups]) => ({
          semester,
          groups: groups.sort((left, right) => left.groupCode.localeCompare(right.groupCode, 'ru'))
        }))
    }));
}

function supersede(database, workspace, id, replacement, now) {
  database.run(`UPDATE academic_grade_imports
    SET is_current = 0, lifecycle_status = 'superseded', superseded_by_import_id = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ? AND is_current = 1`, replacement, now, workspace, id);
}

function activeInSlot(database, workspace, groupId, periodId, key, context, editedId) {
  const row = database.get(`SELECT i.id, dv.document_id, doc.lifecycle_status FROM academic_grade_imports i
    JOIN document_versions dv ON dv.id = i.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id
    WHERE i.workspace_id = ? AND i.group_id = ? AND i.period_id = ? AND i.subject_key = ? AND i.is_current = 1`,
  workspace, groupId, periodId, key);
  if (row?.lifecycle_status === 'active' && row.id !== editedId && context?.enabled &&
      !canManageDocument(database, workspace, context, row.document_id)) {
    problem('academic_access_forbidden', 'Нет права заменять актуальную ведомость.', 403);
  }
  return row;
}

// An edit can change the subject or the group. Restoring the prior version
// must consider both the destination and the current revision of that series.
function restoreTargets(database, workspace, run) {
  if (run.is_current) return [];
  return database.all(`SELECT i.id, dv.document_id, doc.lifecycle_status FROM academic_grade_imports i
    JOIN document_versions dv ON dv.id = i.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id
    WHERE i.workspace_id = ? AND i.is_current = 1 AND i.id <> ? AND (
      (i.group_id = ? AND i.period_id = ? AND i.subject_key = ?) OR
      (i.source_document_version_id = ? AND COALESCE(json_extract(i.profile_json, '$.seriesId'), i.id) = ?)
    )`, workspace, run.id, run.group_id, run.period_id, run.subject_key,
  run.source_document_version_id, run.profile.seriesId || run.id);
}

export function academicRestoreTarget(database, workspace, run, context) {
  const active = restoreTargets(database, workspace, run).filter(row => row.lifecycle_status === 'active');
  if (active.length !== 1) return null;
  if (context?.enabled && !canManageDocument(database, workspace, context, active[0].document_id)) return null;
  return active[0].id;
}

function audit(database, workspace, action, id, actor, details, now) {
  database.run(`INSERT INTO audit_log(id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at)
    VALUES (?, ?, ?, ?, 'academic_grade_import', ?, ?, ?)`, newId('audit'), workspace,
  actor ? `person:${actor}` : 'operator', action, id, JSON.stringify(details), now);
}

function registerColumns(database, workspace, importId, table, profile, now) {
  const disciplines = new Map();
  const counts = new Map();
  for (const { name } of profile.disciplines) {
    const key = normalizedName(name);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const occurrences = new Map();
  for (const item of profile.disciplines) {
    const key = normalizedName(item.name);
    const occurrence = (occurrences.get(key) || 0) + 1;
    occurrences.set(key, occurrence);
    const name = profile.disciplineName || item.name;
    const entity = ensureDiscipline(database, workspace, name, now);
    disciplines.set(item.column, entity);
    const topic = profile.mode === 'topics' ? item.name
      : counts.get(key) > 1 ? `${item.name} (${occurrence})` : null;
    let header;
    for (const [n, row] of table.rows) {
      if (n >= profile.headerRow && n < profile.firstDataRow && row.has(item.column)
        && (!header || header.row < n)) header = row.get(item.column);
    }
    database.run(`INSERT INTO academic_grade_import_disciplines(
      id, import_id, discipline_id, source_column, source_name, source_header_cell, created_at, topic_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, newId('acrundisc'), importId, entity.id, item.column, header?.text || '',
    header?.cell || `${columnLetters(item.column)}${profile.headerRow}`, now, topic);
  }
  return disciplines;
}

export async function importAcademicPerformance(database, workspaceId, input = {}, actorPersonId = null, context = null) {
  const source = sourceRow(database, workspaceId, input.documentId);
  validateSource(source);
  const profile = validateProfile(input.profile);
  const key = clean(input.idempotencyKey);
  if (!key) problem('academic_idempotency_required', 'Не удалось определить ключ безопасного повтора.');
  const idempotencyKey = key.length > 500 ? hash(key) : key;
  const tables = await readTables(database, source);
  const table = findTable(tables, profile.sheetName);
  if (!table) problem('academic_sheet_not_found', 'Выбранный лист не найден.');
  if (table.revision && input.sourceRevision !== table.revision) {
    problem('academic_scan_changed', 'Распознавание изменилось. Откройте форму ведомости и проверьте новый предпросмотр.', 409);
  }
  const header = table.rows.get(profile.headerRow);
  if (!header) problem('academic_header_not_found', 'Строка заголовков не найдена.');
  const validColumns = new Set([...table.rows.values()].flatMap(row => [...row.keys()]));
  if (!profile.studentColumns.every(column => validColumns.has(column))) {
    problem('academic_student_header_not_found', 'Колонка со студентами не найдена.');
  }
  if (profile.disciplines.some(item => !validColumns.has(item.column))) {
    problem('academic_discipline_header_not_found', 'Колонка оценок не найдена.');
  }
  const metadata = resolveMetadata(tables, input.metadata || {});
  const corrections = validateCorrections(input.corrections ?? {}, table, profile);
  const replacesImportId = text(input.replacesImportId, 200);
  if (input.automatic && replacesImportId) problem('academic_edit_conflict', 'Изменение ведомости требует проверки.', 409);
  const originalValues = {};
  for (const address of Object.keys(corrections)) {
    const { row, column } = parseCellAddress(address);
    originalValues[address] = column === profile.studentColumn ? readStudentName(table.rows.get(row), profile.studentColumns)
      : table.rows.get(row).get(column)?.text ?? '';
  }
  if (profile.disciplineName && input.profile?.disciplineCell) {
    const cell = findCell(tables, table.name, input.profile.disciplineCell);
    if (cell && cell.row < profile.firstDataRow && normalized(cell.text).includes(normalized(profile.disciplineName))) {
      profile.disciplineCell = cell.cell;
    }
  }
  const profileSnapshot = { mapping: profile, metadata: input.metadata, corrections, originalValues, replacesImportId };
  if (table.revision) profileSnapshot.sourceRevision = table.revision;
  // Retrying an unchanged pre-035 import must also match its original key and request hash.
  const { sheetName, headerRow, studentColumn, disciplines: selected } = profile;
  const signature = !table.revision && profile.mode === 'disciplines' && !replacesImportId && !Object.keys(corrections).length &&
    profile.studentColumns.length === 1 && profile.firstDataRow === headerRow + 1
    ? { mapping: { sheetName, headerRow, studentColumn, disciplines: selected }, metadata: input.metadata }
    : profileSnapshot;
  const profileHash = hash(signature);
  const requestHash = hash({
    sourceDocumentVersionId: source.version_id, profile: signature,
    resolvedMetadata: Object.fromEntries(METADATA_KEYS.map(k => [k, metadata[k].value]))
  });
  const subjectKey = normalizedName(profile.disciplineName);
  const disciplineCount = subjectKey ? 1 : new Set(profile.disciplines.map(item => normalizedName(item.name))).size;
  const now = new Date().toISOString();

  return database.transaction(() => {
    const latest = sourceRow(database, workspaceId, source.document_id);
    validateSource(latest);
    if (source.version_id !== latest.version_id || (input.sourceDocumentVersionId && input.sourceDocumentVersionId !== latest.version_id)) {
      problem('academic_source_changed', 'Файл обновлён. Откройте новую версию ведомости.', 409);
    }
    if (context?.enabled) assertObjectAccess(database, workspaceId, context, 'document', source.document_id, 'edit');
    const existing = database.get(`SELECT id, request_hash, processing_status FROM academic_grade_imports
      WHERE workspace_id = ? AND (idempotency_key = ? OR (source_document_version_id = ? AND profile_hash = ?))
      ORDER BY (idempotency_key = ?) DESC LIMIT 1`, workspaceId, idempotencyKey, source.version_id, profileHash, idempotencyKey);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        problem('academic_idempotency_conflict', 'Параметры повторного импорта отличаются от исходных.', 409);
      }
      if (existing.processing_status !== 'failed') return getAcademicImport(database, workspaceId, existing.id);
    }
    const prior = replacesImportId ? getAcademicImport(database, workspaceId, replacesImportId) : null;
    if (replacesImportId) {
      if (!prior?.is_current || prior.source_document_version_id !== source.version_id) {
        problem('academic_edit_stale', 'Ведомость изменилась. Откройте актуальную версию.', 409);
      }
      const previous = prior.profile.mapping;
      profileSnapshot.seriesId = prior.profile.seriesId || prior.id;
      const revisedScan = table.revision && prior.profile.sourceRevision !== table.revision;
      for (const address of Object.keys(prior.profile.corrections || {})) {
        const { row, column: nameColumn } = parseCellAddress(address);
        if (revisedScan) {
          const saved = database.get(`SELECT source_locator_json FROM academic_grade_import_students
            WHERE import_id = ? AND sheet_name = ? AND row_no = ?`, prior.id, previous.sheetName, row);
          const before = parseJson(saved?.source_locator_json);
          const current = table.rows.get(row)?.get(profile.studentColumn)?.locator;
          if (!current || current.page !== before.page || current.startLine !== before.startLine ||
              readStudentName(table.rows.get(row), profile.studentColumns) !== before.originalName) {
            problem('academic_scan_moved', 'После распознавания изменились строки с ручными правками. Сохраните прежнюю ведомость в архиве и импортируйте таблицу заново.', 409);
          }
        }
        if (previous.sheetName !== profile.sheetName || !Object.hasOwn(corrections, address) ||
            (nameColumn === previous.studentColumn) !== (nameColumn === profile.studentColumn)) {
          problem('academic_correction_conflict', 'Сохраните исправленные ячейки на прежнем листе и в прежних колонках.', 409);
        }
      }
    }
    const group = ensureGroup(database, workspaceId, metadata.groupCode.value, now);
    const period = ensurePeriod(database, workspaceId, metadata.academicYear.value, metadata.semester.value, now);
    const current = activeInSlot(database, workspaceId, group.id, period.id, subjectKey, context, prior?.id);
    // Check the destination again in the write transaction, after processing and ACL checks.
    if (!prior && current?.lifecycle_status === 'active' &&
        (input.automatic || (Object.hasOwn(input, 'expectedCurrentId') && input.expectedCurrentId !== current.id))) {
      problem('academic_slot_occupied', 'Для этой группы, периода и предмета уже есть действующая ведомость.',
        409, { currentId: current.id });
    }
    if (prior && current?.lifecycle_status === 'active' && current.id !== prior.id) {
      problem('academic_edit_conflict', 'На этот период и предмет уже есть другая действующая ведомость.', 409);
    }
    const importId = existing?.id || newId('acimport');
    if (existing) {
      // Failed imports from older versions contain no accepted revision. Retry atomically.
      database.run("DELETE FROM academic_grade_imports WHERE id = ? AND processing_status = 'failed'", importId);
    }
    database.run(`INSERT INTO academic_grade_imports(
      id, workspace_id, source_document_version_id, source_name, group_id, period_id,
      idempotency_key, request_hash, profile_hash, processing_status,
      lifecycle_status, is_current, profile_json, discipline_count,
      created_by_person_id, created_at, updated_at, subject_key, discipline_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 'active', 0, ?, ?, ?, ?, ?, ?, ?)`,
    importId, workspaceId, source.version_id, source.original_name, group.id, period.id,
    idempotencyKey, requestHash, profileHash, JSON.stringify(profileSnapshot), disciplineCount, actorPersonId,
    now, now, subjectKey, profile.disciplineName);
    for (const fieldKey of METADATA_KEYS) {
      const binding = metadata[fieldKey];
      database.run(`INSERT INTO academic_grade_import_metadata(
        id, import_id, field_key, normalized_value, raw_value, source_kind,
        source_locator_json, normalization_rule, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, newId('acmeta'), importId, fieldKey, String(binding.value), binding.rawValue,
      binding.sourceKind, JSON.stringify(binding.locator || {}), binding.normalizationRule, now);
    }
    const disciplines = registerColumns(database, workspaceId, importId, table, profile, now);
    if (current && current.lifecycle_status !== 'active') supersede(database, workspaceId, current.id, null, now);
    if (prior || current?.lifecycle_status === 'active') supersede(database, workspaceId, (prior || current).id, importId, now);
    processRows(database, { workspaceId, source, profile, table, group, period, disciplines, importId, now, corrections });
    const result = getAcademicImport(database, workspaceId, importId);
    if (input.automatic && (result.review_cells || result.issue_count || result.empty_cells || !result.accepted_cells)) {
      problem('academic_check_mapping', 'Проверьте разметку. В ведомости есть пропуски или неоднозначные строки.', 409);
    }
    audit(database, workspaceId, prior ? 'academic.corrected' : 'academic.imported', importId, actorPersonId,
      { replacesImportId, cells: Object.keys(corrections), sourceDocumentVersionId: source.version_id }, now);
    return result;
  });
}

export function archiveAcademicImport(database, workspaceId, importId, actorPersonId, reason = null, remove = false) {
  return database.transaction(() => {
    const current = getAcademicImport(database, workspaceId, importId);
    if (!current) problem('academic_import_not_found', 'Ведомость не найдена.', 404);
    if (current.deleted_at || (current.lifecycle_status === 'archived' && !remove)) return current;
    const now = new Date().toISOString();
    database.run(`UPDATE academic_grade_imports
      SET lifecycle_status = 'archived', is_current = 0, archived_at = ?, deleted_at = ?,
        archived_by_person_id = ?, archive_reason = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?`, now, remove ? now : null, actorPersonId, text(reason, 1000), now, workspaceId, importId);
    audit(database, workspaceId, remove ? 'academic.deleted' : 'academic.archived', importId, actorPersonId, {}, now);
    return getAcademicImport(database, workspaceId, importId);
  });
}

export function restoreAcademicImport(database, workspaceId, importId, actorPersonId, context = null, replaceCurrent = null) {
  return database.transaction(() => {
    const current = getAcademicImport(database, workspaceId, importId);
    if (!current) problem('academic_import_not_found', 'Ведомость не найдена.', 404);
    if (current.is_current) return current;
    if (!['completed', 'completed_with_review'].includes(current.processing_status)) {
      problem('academic_restore_unavailable', 'Восстановить можно только успешно обработанную ведомость.', 409);
    }
    if (current.source_lifecycle_status !== 'active') {
      problem('academic_source_inactive', 'Сначала восстановите исходный документ.', 409);
    }
    const now = new Date().toISOString();
    const targets = restoreTargets(database, workspaceId, current);
    const active = targets.filter(row => row.lifecycle_status === 'active');
    if (context?.enabled && active.some(row => !canManageDocument(database, workspaceId, context, row.document_id))) {
      problem('academic_access_forbidden', 'Нет права заменять актуальную ведомость.', 403);
    }
    if (active.length > 1) {
      problem('academic_restore_conflict', 'Восстановление затрагивает две ведомости. Сначала перенесите одну из них в архив.', 409);
    }
    if (active.length && active[0].id !== replaceCurrent) {
      problem('academic_restore_conflict', 'Есть другая актуальная ведомость. Обновите историю и подтвердите замену.', 409);
    }
    for (const target of targets) supersede(database, workspaceId, target.id,
      target.lifecycle_status === 'active' ? importId : null, now);
    database.run(`UPDATE academic_grade_imports
      SET lifecycle_status = 'active', is_current = 1, superseded_by_import_id = NULL, deleted_at = NULL,
        archived_at = NULL, archived_by_person_id = NULL, archive_reason = NULL, updated_at = ?
      WHERE workspace_id = ? AND id = ?`, now, workspaceId, importId);
    audit(database, workspaceId, 'academic.restored', importId, actorPersonId, { previous: active[0]?.id || null }, now);
    return getAcademicImport(database, workspaceId, importId);
  });
}

export function academicDisciplineDetails(database, workspaceId, importId, disciplineId) {
  const run = getAcademicImport(database, workspaceId, importId);
  if (!run) problem('academic_import_not_found', 'Ведомость не найдена.', 404);
  const discipline = database.get(`
    SELECT * FROM academic_disciplines WHERE workspace_id = ? AND id = ?
  `, workspaceId, disciplineId);
  if (!discipline) problem('academic_discipline_not_found', 'Дисциплина не найдена.', 404);
  const items = database.all(`
    SELECT ast.id AS student_id, ast.display_name,
      COALESCE(agr.corrected_value, agr.raw_value) AS raw_value, agr.raw_value AS original_value,
      agid.topic_name AS topic, agis.student_cell_address, agis.source_locator_json AS student_locator_json,
      agr.grade_category, agr.numeric_value,
      COALESCE(agr.status, 'empty') AS status, agr.review_message,
      agis.sheet_name, COALESCE(agr.cell_address, '') AS cell_address,
      agis.row_no, agid.source_column AS column_no,
      agr.source_locator_json,
      dv.document_id AS source_document_id,
      dv.id AS source_document_version_id
    FROM academic_grade_import_students agis
    JOIN academic_group_memberships agm ON agm.id = agis.membership_id
    JOIN academic_students ast ON ast.id = agm.student_id
    JOIN academic_grade_imports agi ON agi.id = agis.import_id
    JOIN academic_grade_import_disciplines agid
      ON agid.import_id = agi.id AND agid.discipline_id = ?
    JOIN document_versions dv ON dv.id = agi.source_document_version_id
    LEFT JOIN academic_grade_records agr
      ON agr.import_id = agi.id
      AND agr.membership_id = agis.membership_id
      AND agr.discipline_id = agid.discipline_id AND agr.column_no = agid.source_column
    WHERE agi.workspace_id = ? AND agi.id = ?
    ORDER BY ast.display_name COLLATE NOCASE, agid.source_column
  `, disciplineId, workspaceId, importId).map((item) => {
    const studentLocator = parseJson(item.student_locator_json);
    const cellAddress = item.cell_address || `${columnLetters(item.column_no)}${item.row_no}`;
    return {
      ...item,
      cell_address: cellAddress,
      student_cells: studentLocator.cells || [item.student_cell_address],
      original_name: studentLocator.originalName ?? item.display_name,
      original_value: item.original_value ?? run.profile.originalValues?.[cellAddress] ?? null,
      locator: item.source_locator_json
        ? parseJson(item.source_locator_json)
        : {
          kind: 'academic_empty_cell',
          page: studentLocator.page,
          origin: studentLocator.origin,
          sheet: item.sheet_name,
          row: Number(item.row_no),
          column: Number(item.column_no),
          cell: cellAddress
        }
    };
  });
  return { run, discipline, items };
}

function csvCell(value) {
  const raw = String(value ?? '');
  const source = /^[=+@-]/u.test(raw) ? "'" + raw : raw;
  return /[;"\r\n]/u.test(source) ? `"${source.replaceAll('"', '""')}"` : source;
}

function localizedAverage(value) {
  return value === null || value === undefined
    ? ''
    : Number(value).toLocaleString('ru-RU', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
}

export function academicExport(database, workspaceId, importIds, format = 'csv') {
  const ids = [...new Set((Array.isArray(importIds) ? importIds : [importIds]).filter(Boolean))];
  if (!ids.length) problem('academic_export_empty', 'Нет ведомостей для выгрузки.', 404);
  const rows = academicSummary(database, workspaceId, ids);
  const placeholders = ids.map(() => '?').join(',');
  const runs = ids.map((id) => getAcademicImport(database, workspaceId, id)).filter(Boolean);
  const metadata = database.all(`
    SELECT agim.import_id, agim.field_key, agim.normalized_value, agim.raw_value,
      agim.source_kind, agim.source_locator_json, agim.normalization_rule,
      dv.document_id, agi.source_document_version_id, fb.sha256
    FROM academic_grade_import_metadata agim
    JOIN academic_grade_imports agi ON agi.id = agim.import_id
    JOIN document_versions dv ON dv.id = agi.source_document_version_id
    JOIN file_blobs fb ON fb.sha256 = dv.blob_sha256
    WHERE agim.import_id IN (${placeholders})
    ORDER BY agim.import_id, agim.field_key
  `, ...ids).map((item) => ({ ...item, locator: parseJson(item.source_locator_json) }));
  const grades = database.all(`
    SELECT agr.id AS grade_record_id, agr.import_id, ad.id AS discipline_id,
      ad.name AS discipline, ast.id AS student_id, ast.display_name AS student,
      agr.raw_value, agr.corrected_value, agr.grade_category, agr.numeric_value, agr.status,
      agid.topic_name AS topic, agid.source_header_cell, agid.source_name AS header_label,
      agr.sheet_name, agr.cell_address, agr.row_no, agr.column_no,
      agr.source_locator_json, dv.document_id,
      dv.id AS document_version_id, fb.sha256
    FROM academic_grade_records agr
    JOIN academic_grade_import_disciplines agid ON agid.import_id = agr.import_id AND agid.source_column = agr.column_no
    JOIN academic_disciplines ad ON ad.id = agr.discipline_id
    JOIN academic_group_memberships agm ON agm.id = agr.membership_id
    JOIN academic_students ast ON ast.id = agm.student_id
    JOIN academic_grade_imports agi ON agi.id = agr.import_id
    JOIN document_versions dv ON dv.id = agi.source_document_version_id
    JOIN file_blobs fb ON fb.sha256 = dv.blob_sha256
    WHERE agr.workspace_id = ? AND agr.import_id IN (${placeholders})
    ORDER BY agr.import_id, ad.name COLLATE NOCASE, ast.display_name COLLATE NOCASE, agr.column_no
  `, workspaceId, ...ids).map((item) => ({ ...item, locator: parseJson(item.source_locator_json) }));

  if (format === 'csv') {
    const header = [
      'Учебный год', 'Семестр', 'Учебная группа', 'Дисциплина', 'Всего значений',
      'Отлично', 'Хорошо', 'Удовлетворительно', 'Неудовлетворительно',
      'Не аттестован', 'Требует проверки', 'Средний балл'
    ];
    const lines = [header, ...rows.map((row) => [
      row.academic_year,
      row.semester,
      row.group_code,
      row.discipline,
      row.recorded_values,
      row.excellent,
      row.good,
      row.satisfactory,
      row.unsatisfactory,
      row.not_attested,
      row.needs_review,
      localizedAverage(row.average_grade)
    ])];
    const topics = grades.filter(item => item.topic);
    if (topics.length) {
      const byId = new Map(runs.map(run => [run.id, run]));
      lines.push([], ['ОЦЕНКИ ПО ТЕМАМ'], ['Учебный год', 'Семестр', 'Группа', 'Дисциплина', 'Тема', 'ФИО', 'Оценка', 'Лист', 'Ячейка']);
      for (const grade of topics) {
        const run = byId.get(grade.import_id);
        lines.push([run.academic_year, run.semester, run.group_code, grade.discipline, grade.topic,
          grade.student, grade.corrected_value ?? grade.raw_value, grade.sheet_name, grade.cell_address]);
      }
    }
    return {
      mediaType: 'text/csv; charset=utf-8',
      extension: 'csv',
      body: `\uFEFF${lines.map((line) => line.map(csvCell).join(';')).join('\r\n')}\r\n`
    };
  }

  const report = {
    generatedAt: new Date().toISOString(),
    scope: runs.map((run) => ({
      importId: run.id,
      academicYear: run.academic_year,
      semester: run.semester,
      groupCode: run.group_code,
      sourceDocumentId: run.source_document_id,
      sourceDocumentVersionId: run.source_document_version_id,
      sourceSha256: run.source_sha256,
      profile: run.profile
    })),
    rows
  };
  if (format === 'json') {
    return {
      mediaType: 'application/json; charset=utf-8',
      extension: 'json',
      body: `${JSON.stringify({ report, metadata, grades }, null, 2)}\n`
    };
  }
  if (format === 'sources') {
    return {
      mediaType: 'application/json; charset=utf-8',
      extension: 'sources.json',
      body: `${JSON.stringify({ generatedAt: report.generatedAt, imports: report.scope, metadata, grades }, null, 2)}\n`
    };
  }
  problem('academic_export_format_invalid', 'Неизвестный формат выгрузки.', 400, { format });
}

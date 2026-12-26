import {
  $ap, academicApi, academicState, canCorrect, closeModal, esc, modal, modalError,
  pageStatus, submitAcademic
} from './academic-performance-state.js';
import { uploadSource } from './upload-feedback.js';
import { refreshAcademicPerformance, selectAcademicRun } from './academic-performance-actions.js';

const metadataLabels = { groupCode: 'Учебная группа', academicYear: 'Учебный год', semester: 'Семестр' };
const closeButton = '<button class="icon-button" type="button" aria-label="Закрыть" data-academic-close>×</button>';

function uploadMarkup() {
  return `
    <header class="academic-modal-head"><div><span>Оценки</span><h3 id="academic-modal-title">Загрузить ведомость</h3></div>${closeButton}</header>
    <form class="academic-modal-body" data-academic-upload-form>
      <label class="academic-file-drop"><input name="file" type="file" accept=".xlsx,.ods,.csv,.txt,.docx,.odt,.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp" required><strong>Выберите ведомость</strong><span>XLSX, ODS, CSV, DOCX, ODT или скан таблицы в PDF и изображениях</span></label>
      <div class="academic-upload-state hidden" data-academic-upload-state role="status"></div>
      <p class="academic-inline-error hidden" data-academic-error role="alert"></p>
      <div class="academic-modal-actions"><button class="quiet-button" type="button" data-academic-close>Отмена</button><button class="primary-button" type="submit">Загрузить и рассчитать</button></div>
    </form>`;
}

async function waitForDocument(documentId, request) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && request === academicState.importRequest) {
    const documentItem = await academicApi(`/api/documents/${encodeURIComponent(documentId)}`);
    if (['processed', 'needs_review'].includes(documentItem.processing_status)) return;
    if (documentItem.processing_status === 'failed') {
      throw new Error('Файл сохранён, но таблицу не удалось обработать. Проверьте формат документа.');
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error('Файл сохранён, обработка продолжается. Повторите проверку через минуту.');
}

function initialMetadata(analysis, sheetName, prior) {
  const metadata = {};
  for (const key of Object.keys(metadataLabels)) {
    const field = analysis.metadata?.[key];
    const candidates = field?.candidates?.filter(item => item.sheetName === sheetName) || [];
    const strong = candidates.filter(item => item.confidence >= 90);
    const unique = new Set(strong.map(item => item.value)).size === 1;
    const preferred = unique ? strong[0] : null;
    metadata[key] = prior?.[key] || (preferred
      ? { mode: 'cell', sheetName: preferred.sheetName, cell: preferred.cell }
      : { mode: 'manual', value: '' });
  }
  return metadata;
}

function buildDraft(sheet, metadata, prior) {
  const source = prior || sheet;
  return {
    sheetName: sheet.name, metadata,
    mode: source.mode || 'disciplines',
    disciplineName: source.disciplineName || '',
    headerRow: source.headerRow || 1,
    firstDataRow: source.firstDataRow || Number(source.headerRow || 1) + 1,
    studentColumns: source.studentColumns?.length ? source.studentColumns : [source.studentColumn || 1],
    disciplines: (source.disciplines || []).map(item => ({ ...item, selected: true }))
  };
}

function metadataField(key, draft, analysis) {
  const binding = draft.metadata[key];
  const label = metadataLabels[key];
  const options = [...(analysis.cellOptions || [])];
  const isCell = binding.mode === 'cell';
  const selected = binding.sheetName && binding.cell ? JSON.stringify([binding.sheetName, binding.cell]) : '';
  if (selected && !options.some(item => item.sheetName === binding.sheetName && item.cell === binding.cell)) {
    const candidate = analysis.metadata?.[key]?.candidates?.find(item => item.sheetName === binding.sheetName && item.cell === binding.cell);
    options.unshift({ ...binding, value: candidate?.rawValue || academicState.editing?.metadata.find(item => item.fieldKey === key)?.value || label });
  }
  const placeholder = { groupCode: 'ИВТ-31', semester: '1 или 2', academicYear: '2026/2027' }[key];
  const optionHtml = options.map(item => {
    const value = JSON.stringify([item.sheetName, item.cell]);
    const sheet = analysis.sheets.length > 1 ? item.sheetName + ' · ' : '';
    return `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(item.value)} · ${esc(sheet + item.cell)}</option>`;
  }).join('');
  return `<fieldset class="academic-metadata-field" data-meta-field="${key}">
    <legend>${label}</legend>
    <select aria-label="Источник поля «${label}»" data-meta-mode="${key}">
      <option value="cell" ${isCell ? 'selected' : ''}>Из ячейки</option>
      <option value="manual" ${isCell ? '' : 'selected'}>Вручную</option>
    </select>
    <select class="${isCell ? '' : 'hidden'}" aria-label="${label}" data-meta-cell="${key}">
      <option value="">Выберите ячейку</option>${optionHtml}
    </select>
    <input class="${isCell ? 'hidden' : ''}" aria-label="${label}" data-meta-manual="${key}" placeholder="${placeholder}" value="${esc(binding.value || '')}">
  </fieldset>`;
}

function sheetByName(name) {
  return academicState.analysis.sheets.find(item => item.name === name);
}

function columns(sheet, draft) {
  const cols = new Map(sheet.headers.map(item => [item.column, item]));
  for (const field of draft.disciplines) {
    if (!cols.has(field.column)) cols.set(field.column, { column: field.column, cell: field.cell, label: field.name });
  }
  for (const cell of academicState.analysis.cellOptions) {
    if (cell.sheetName === sheet.name && cell.row === draft.headerRow && (sheet.headerRow !== draft.headerRow || !cols.has(cell.column))) {
      cols.set(cell.column, { column: cell.column, label: cell.value, cell: cell.cell });
    }
  }
  return [...cols.values()].sort((a, b) => a.column - b.column);
}

function columnChooser(draft, sheet) {
  const headers = columns(sheet, draft);
  const nameOptions = selected => headers.map(header =>
    `<option value="${header.column}" ${header.column === selected ? 'selected' : ''}>${esc(header.cell)} · ${esc(header.label)}</option>`
  ).join('');
  return `<div class="academic-mapping-grid">
    <label class="field"><span>Строка заголовков</span><input type="number" min="1" data-academic-header-row value="${draft.headerRow}"></label>
    <label class="field"><span>Первая строка оценок</span><input type="number" min="1" data-academic-first-row value="${draft.firstDataRow}"></label>
    <label class="field"><span>ФИО или фамилия</span><select data-academic-student-column>${nameOptions(draft.studentColumns[0])}</select></label>
    <label class="field"><span>Имя отдельно</span><select data-academic-name-part><option value="">Нет</option>${nameOptions(draft.studentColumns[1])}</select></label>
    <label class="field"><span>Отчество отдельно</span><select data-academic-name-part><option value="">Нет</option>${nameOptions(draft.studentColumns[2])}</select></label>
  </div>
  <section class="academic-discipline-section">
    <strong data-academic-column-label>${draft.mode === 'topics' ? 'Темы' : 'Дисциплины'}</strong>
    <div>${headers.map(header => {
      const field = draft.disciplines.find(item => item.column === header.column);
      const isName = draft.studentColumns.includes(header.column);
      return `<label class="academic-discipline-choice ${field?.selected ? 'selected' : ''}" ${isName ? 'hidden' : ''}>
        <input type="checkbox" data-discipline-column="${header.column}" aria-label="Учитывать ${esc(header.cell)}" ${field?.selected && !isName ? 'checked' : ''}>
        <span>${esc(header.cell)}</span>
        <input type="text" data-discipline-name="${header.column}" value="${esc(field?.name || header.label)}" aria-label="Название столбца ${esc(header.cell)}">
      </label>`;
    }).join('')}</div>
  </section>`;
}

function previewMarkup(sheet, draft) {
  const columns = draft.disciplines.filter(item => item.selected);
  const corrections = academicState.editing?.profile.corrections || {};
  const rows = new Map();
  function addValue(row, column, cell, value) {
    if (row < draft.firstDataRow) return;
    if (!rows.has(row)) rows.set(row, new Map());
    rows.get(row).set(column, { value: corrections[cell] ?? value, corrected: Object.hasOwn(corrections, cell) });
  }
  for (const row of sheet.preview || []) {
    for (const grade of row.grades) addValue(row.row, grade.column, grade.cell, grade.value);
  }
  for (const cell of academicState.analysis.cellOptions || []) {
    if (cell.sheetName === sheet.name) addValue(cell.row, cell.column, cell.cell, cell.value);
  }
  const sample = [...rows].sort(([a], [b]) => a - b).slice(0, 5);
  if (!sample.length) return '<p class="academic-helper">Предпросмотр для этих строк недоступен.</p>';
  return `<div class="academic-preview-wrap" tabindex="0" role="region" aria-label="Первые строки ведомости">
    <table><thead><tr><th>ФИО</th>${columns.map(item => `<th>${esc(item.name)}</th>`).join('')}</tr></thead>
    <tbody>${sample.map(([number, row]) => {
      const first = row.get(draft.studentColumns[0]);
      const name = first?.corrected ? first.value : draft.studentColumns.map(col => row.get(col)?.value).filter(Boolean).join(' ');
      const original = sheet.preview?.find(item => item.row === number)?.student;
      const fallback = draft.studentColumns[0] === sheet.studentColumn ? original : null;
      return `<tr><th>${esc(name || fallback || '—')}</th>${columns.map(item => `<td>${esc(row.get(item.column)?.value || '—')}</td>`).join('')}</tr>`;
    }).join('')}</tbody></table>
  </div>`;
}

function mappingMarkup() {
  const { analysis, mappingDraft: draft, editing } = academicState;
  const sheet = sheetByName(draft.sheetName);
  const topics = draft.mode === 'topics';
  const lockedSheet = Object.keys(editing?.profile.corrections || {}).length > 0;
  const revised = editing && analysis.source.revision && editing.profile.sourceRevision !== analysis.source.revision;
  const automatic = sheet.ready ? 'Структура оценок найдена автоматически' : 'Проверьте столбцы с именами и оценками';
  const model = { used: 'Локальный ИИ помог определить столбцы.', unavailable: 'ИИ недоступен. Использован разбор таблицы.',
    invalid: 'Использован разбор таблицы без ИИ.' }[sheet.modelStatus];
  return `
    <header class="academic-modal-head"><div><span>Ведомость</span>
      <h3 id="academic-modal-title">${editing ? 'Изменить ведомость' : 'Проверьте поля ведомости'}</h3></div>${closeButton}</header>
    <form class="academic-panel-form" data-academic-mapping-form>
      <div class="academic-modal-body">
        <div class="academic-source-card"><strong>${esc(analysis.source.originalName)}</strong><span>${editing ? 'Сохранённые настройки ведомости' : automatic + (model ? '. ' + model : '')}</span></div>
        ${revised ? '<p role="status" class="academic-review">Распознанный текст изменился. Сверьте ФИО и оценки перед сохранением новой версии.</p>' : ''}
        <div class="academic-subject-grid">
          <label class="field ${analysis.sheets.length === 1 ? 'hidden' : ''}"><span>Лист</span><select data-academic-sheet ${lockedSheet ? 'disabled' : ''}>${analysis.sheets.map(item => `<option value="${esc(item.name)}" ${item.name === sheet.name ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}</select></label>
          <label class="field"><span>В столбцах</span><select data-academic-mode>
            <option value="topics" ${topics ? 'selected' : ''}>Темы одной дисциплины</option>
            <option value="disciplines" ${topics ? '' : 'selected'}>Разные дисциплины</option>
          </select></label>
          <label class="field"><span>Дисциплина</span><input data-academic-subject name="disciplineName" value="${esc(draft.disciplineName)}" maxlength="300" placeholder="${topics ? 'Укажите дисциплину' : 'Введите для перехода к темам'}" ${topics ? 'required' : ''}></label>
        </div>
        <div class="academic-metadata-grid">${Object.keys(metadataLabels).map(key => metadataField(key, draft, analysis)).join('')}</div>
        <div data-academic-preview>${previewMarkup(sheet, draft)}</div>
        <details class="academic-columns" ${!sheet.ready ? 'open' : ''}>
          <summary>Настроить строки и столбцы</summary>
          <div data-academic-column-settings>${columnChooser(draft, sheet)}</div>
        </details>
      </div>
      <div class="academic-modal-actions">
        <p class="academic-inline-error hidden" data-academic-error role="alert"></p>
        <button class="quiet-button" type="button" ${editing ? 'data-academic-close' : 'data-academic-back'}>${editing ? 'Отмена' : 'Назад'}</button>
        <button class="primary-button" type="submit">${editing ? 'Сохранить изменения' : 'Импортировать'}</button>
      </div>
    </form>`;
}

function captureDraft(form) {
  const draft = academicState.mappingDraft;
  draft.mode = $ap('[data-academic-mode]', form).value;
  draft.disciplineName = $ap('[data-academic-subject]', form).value.trim();
  draft.headerRow = Number($ap('[data-academic-header-row]', form).value);
  draft.firstDataRow = Number($ap('[data-academic-first-row]', form).value);
  const names = [...form.querySelectorAll('[data-academic-student-column],[data-academic-name-part]')];
  draft.studentColumns = [...new Set(names.map(select => Number(select.value)).filter(Boolean))];
  draft.disciplines = [...form.querySelectorAll('[data-discipline-column]')].map(checkbox => {
    const column = Number(checkbox.dataset.disciplineColumn);
    const group = checkbox.closest('.academic-discipline-choice');
    group.hidden = draft.studentColumns.includes(column);
    if (group.hidden) checkbox.checked = false;
    group.classList.toggle('selected', checkbox.checked);
    return { column, selected: checkbox.checked, name: $ap('[data-discipline-name]', group).value.trim() };
  });
  for (const key of Object.keys(metadataLabels)) {
    const group = $ap(`[data-meta-field="${key}"]`, form);
    const mode = $ap('[data-meta-mode]', group).value;
    const [sheetName, cell] = JSON.parse($ap('[data-meta-cell]', group).value || '[]');
    draft.metadata[key] = mode === 'cell' ? { mode, sheetName, cell }
      : { mode, value: $ap('[data-meta-manual]', group).value.trim() };
  }
  return draft;
}

function presentMapping() {
  modal(mappingMarkup(), true);
  const form = $ap('[data-academic-mapping-form]');
  const subject = $ap('[data-academic-subject]', form);
  const mode = $ap('[data-academic-mode]', form);
  function updateMode() {
    const topics = mode.value === 'topics';
    subject.required = topics;
    subject.placeholder = topics ? 'Укажите дисциплину' : 'Введите для перехода к темам';
    $ap('[data-academic-column-label]', form).textContent = topics ? 'Темы' : 'Дисциплины';
  }
  subject.oninput = () => {
    if (subject.value.trim()) mode.value = 'topics';
    updateMode();
  };
  mode.onchange = () => {
    if (mode.value === 'disciplines') subject.value = '';
    else subject.value = subject.value || academicState.mappingDraft.disciplineName || '';
    updateMode();
  };
  form.onchange = event => {
    const field = event.target;
    if (field.matches('[data-meta-mode]')) {
      const group = field.closest('[data-meta-field]');
      $ap('[data-meta-cell]', group).classList.toggle('hidden', field.value !== 'cell');
      $ap('[data-meta-manual]', group).classList.toggle('hidden', field.value !== 'manual');
    }
    const draft = captureDraft(form);
    if (field.matches('[data-academic-sheet]')) {
      const sheet = sheetByName(field.value);
      academicState.sheetDrafts.set(draft.sheetName, draft);
      const saved = academicState.editing?.profile;
      const prior = saved?.mapping.sheetName === sheet.name ? saved : null;
      academicState.mappingDraft = academicState.sheetDrafts.get(sheet.name) || buildDraft(
        sheet, initialMetadata(academicState.analysis, sheet.name, prior?.metadata), prior?.mapping);
      presentMapping();
      return;
    }
    const sheet = sheetByName(draft.sheetName);
    if (field.matches('[data-academic-header-row]')) {
      const source = academicState.analysis.cellOptions.filter(cell => cell.sheetName === sheet.name && cell.row === draft.headerRow);
      draft.firstDataRow = draft.headerRow + 1;
      if (source.length) {
        draft.disciplines = source.filter(cell => !draft.studentColumns.includes(cell.column)).map(cell => ({
          name: cell.value, column: cell.column, selected: true, cell: cell.cell
        }));
      }
      $ap('[data-academic-column-settings]', form).innerHTML = columnChooser(draft, sheet);
    }
    $ap('[data-academic-preview]', form).innerHTML = previewMarkup(sheet, draft);
  };
}

export function beginAcademicImport() {
  ++academicState.importRequest;
  academicState.documentId = null;
  academicState.editing = null;
  academicState.analysis = null;
  academicState.mappingDraft = null;
  pageStatus('');
  modal(uploadMarkup());
}

export function backToAcademicUpload() {
  const previous = $ap('[data-academic-mapping-form]');
  if (!previous || !academicState.analysis) return beginAcademicImport();
  if (previous.hasAttribute('aria-busy')) return;
  captureDraft(previous);
  modal(uploadMarkup());
  const form = $ap('[data-academic-upload-form]');
  $ap('[type=file]', form).required = false;
  const status = $ap('[data-academic-upload-state]', form);
  status.textContent = 'Файл сохранён: ' + academicState.analysis.source.originalName;
  status.classList.remove('hidden');
  $ap('[type=submit]', form).textContent = 'Вернуться к разметке';
}

function unambiguousTable(analysis, sheet, draft) {
  if (analysis.sheets.length !== 1 || analysis.source.revision || !sheet.ready ||
      sheet.modelStatus === 'used' || sheet.score < 1000 || !sheet.preview.length ||
      (sheet.mode === 'topics' && !sheet.disciplineCell)) return false;
  return Object.values(draft.metadata).every(item => item.mode === 'cell') &&
    sheet.disciplines.every(item => item.recognizedSamples > 0 && item.recognizedSamples === item.populatedSamples) &&
    sheet.preview.every(row => row.student && row.grades.every(grade => /^[2-5]$/u.test(grade.value)));
}

async function analyzeDocument(documentId, request, editing = null, fromUpload = false) {
  const analysis = await academicApi('/api/academic-performance/analyze', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ documentId })
  });
  if (request !== academicState.importRequest) return;
  if (editing && editing.source_document_version_id !== analysis.source.versionId) {
    throw new Error('Исходный документ изменился. Откройте актуальную версию.');
  }
  const saved = editing?.profile;
  const sheet = analysis.sheets.find(item => item.name === (saved?.mapping.sheetName || analysis.preferredSheet))
    || analysis.sheets.find(item => item.ready) || analysis.sheets[0];
  if (!sheet) throw new Error('В файле нет листов с оценками. Проверьте исходный документ.');
  academicState.documentId = documentId;
  academicState.editing = editing;
  academicState.analysis = analysis;
  academicState.sheetDrafts.clear();
  academicState.mappingDraft = buildDraft(sheet, initialMetadata(analysis, sheet.name, saved?.metadata), saved?.mapping);
  presentMapping();
  if (fromUpload && unambiguousTable(analysis, sheet, academicState.mappingDraft)) {
    await saveAcademicImport($ap('[data-academic-mapping-form]'), true);
  }
}

function suggestScanCorrection(container, error, documentId) {
  if (!documentId || error.code !== 'academic_scan_unreadable') return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary-button';
  button.dataset.correctOcr = documentId;
  button.textContent = 'Исправить распознанный текст';
  container.append(button);
}

export async function openAcademicDocument(documentId, name, run = null) {
  if (!documentId || (run && !canCorrect(run))) return;
  const request = ++academicState.importRequest;
  pageStatus('');
  modal(`<header class="academic-modal-head"><h3 id="academic-modal-title">${esc(name || 'Ведомость')}</h3>${closeButton}</header>
    <div class="academic-modal-body" data-academic-loading role="status">Распознаём ведомость…</div>`);
  try {
    if (!run) {
      await refreshAcademicPerformance();
      if (request !== academicState.importRequest) return;
      const existing = academicState.items.find(item => item.source_document_id === documentId && item.is_current);
      if (existing) {
        closeModal();
        if (existing.id !== academicState.selectedId) await selectAcademicRun(existing.id);
        $ap('.academic-summary-head')?.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    await waitForDocument(documentId, request);
    if (request === academicState.importRequest) await analyzeDocument(documentId, request, run);
  } catch (error) {
    if (request !== academicState.importRequest) return;
    const body = $ap('[data-academic-loading]');
    body.innerHTML = `<p class="academic-inline-error" role="alert">${esc(error.message)}</p>
      <div class="academic-modal-actions">
        <button type="button" class="quiet-button" data-academic-back>Выбрать другой файл</button>
        <button type="button" class="primary-button" data-academic-retry>Повторить</button>
      </div>`;
    suggestScanCorrection($ap('[role="alert"]', body), error, documentId);
    $ap('[data-academic-retry]', body).onclick = () => openAcademicDocument(documentId, name, run);
  }
}

export async function saveAcademicUpload(form) {
  if (form.hasAttribute('aria-busy')) return;
  if (academicState.documentId && academicState.analysis && academicState.mappingDraft) return presentMapping();
  const request = ++academicState.importRequest;
  const file = new FormData(form).get('file');
  const submit = $ap('button[type="submit"]', form);
  const state = $ap('[data-academic-upload-state]', form);
  form.setAttribute('aria-busy', 'true');
  const controls = [submit, $ap('input[type="file"]', form), $ap('[data-academic-file-reselect]', form)].filter(Boolean);
  controls.forEach(control => { control.disabled = true; });
  modalError(form, '');
  try {
    if (!academicState.documentId) {
      if (!(file instanceof File) || !file.size) throw new Error('Выберите файл ведомости.');
      state.textContent = 'Сохраняем файл…';
      const uploaded = await uploadSource(file, 'academic_performance');
      if (request !== academicState.importRequest) return;
      academicState.documentId = uploaded.documentId;
    }
    const documentId = academicState.documentId;
    state.textContent = 'Файл сохранён. Читаем таблицу…';
    await waitForDocument(documentId, request);
    if (request !== academicState.importRequest) return;
    state.textContent = 'Определяем ФИО, дисциплины и темы…';
    await analyzeDocument(documentId, request, null, true);
  } catch (error) {
    if (request !== academicState.importRequest) return;
    modalError(form, error.message);
    suggestScanCorrection($ap('[data-academic-error]', form), error, academicState.documentId);
    if (academicState.documentId) state.textContent = 'Повторная проверка использует сохранённый файл.';
    else if (file?.name) state.textContent = `Выбран файл: ${file.name}`;
  } finally {
    controls.forEach(control => { control.disabled = false; });
    form.removeAttribute('aria-busy');
  }
}

function importPayload(form) {
  const draft = captureDraft(form);
  const { editing, documentId, analysis } = academicState;
  const { studentColumns, metadata, sheetName, headerRow, firstDataRow, mode } = draft;
  const sheet = sheetByName(sheetName);
  const disciplines = draft.disciplines.filter(item => item.selected).map(({ column, name }) => ({ column, name }));
  if (disciplines.length === 0 || !studentColumns.length || disciplines.some(item => !item.name)) {
    $ap('.academic-columns', form).open = true;
    throw new Error('Укажите столбец ФИО и хотя бы один столбец с оценками. У каждого выбранного столбца должно быть название.');
  }
  return {
    documentId, sourceDocumentVersionId: analysis.source.versionId, metadata,
    sourceRevision: analysis.source.revision,
    profile: {
      sheetName, headerRow, firstDataRow, mode, studentColumns,
      studentColumn: studentColumns[0], disciplines,
      disciplineName: mode === 'topics' ? draft.disciplineName : null,
      disciplineCell: mode === 'topics' && draft.disciplineName === sheet.disciplineName ? sheet.disciplineCell : null
    },
    ...(editing ? { replacesImportId: editing.id, corrections: editing.profile.corrections || {} } : {})
  };
}

export async function saveAcademicImport(form, automatic = false) {
  if (form.hasAttribute('aria-busy')) return;
  const request = ++academicState.importRequest;
  const submit = $ap('button[type="submit"]', form);
  const label = submit.textContent;
  form.setAttribute('aria-busy', 'true');
  submit.disabled = true;
  form.inert = true;
  submit.textContent = 'Сохраняем…';
  modalError(form, '');
  try {
    const payload = importPayload(form);
    let result;
    try {
      result = await submitAcademic({ ...payload, expectedCurrentId: null, automatic });
    } catch (error) {
      if (request !== academicState.importRequest) return;
      if (automatic || error.code !== 'academic_slot_occupied' || !error.details?.currentId) throw error;
      if (!window.confirm(error.message + ' Заменить её? Предыдущая версия останется в истории.')) return;
      result = await submitAcademic({ ...payload, expectedCurrentId: error.details.currentId });
    }
    if (request !== academicState.importRequest) return;
    academicState.includeHistory = !result.is_current;
    academicState.selectedId = result.id;
    const editing = Boolean(payload.replacesImportId);
    await refreshAcademicPerformance(result.id);
    if (request !== academicState.importRequest) return;
    if (automatic && result.is_current) {
      closeModal();
      pageStatus('Ведомость рассчитана. Группа ' + result.group_code + ', оценок принято: ' + result.accepted_cells + '.');
      return;
    }
    if (editing && result.is_current) {
      closeModal();
      pageStatus('Изменения сохранены. Прежняя версия доступна в истории.');
      return;
    }
    const note = !result.is_current ? 'Эта ведомость уже есть в истории. Её можно вернуть.'
      : result.processing_status === 'completed_with_review' ? 'Расчёт готов. Отдельные ячейки требуют проверки.' : '';
    modal(`
      <header class="academic-modal-head"><div><span>Импорт завершён</span><h3 id="academic-modal-title">Сводка готова</h3></div>${closeButton}</header>
      <div class="academic-modal-body">
        <div class="academic-result-grid"><div><span>Учебный год</span><strong>${esc(result.academic_year)}</strong></div><div><span>Семестр</span><strong>${result.semester}</strong></div><div><span>Группа</span><strong>${esc(result.group_code)}</strong></div></div>
        <div class="academic-metrics academic-result-metrics"><div><strong>${result.total_students}</strong><span>Студенты</span></div><div><strong>${result.discipline_count}</strong><span>Дисциплины</span></div><div><strong>${result.accepted_cells}</strong><span>Принято</span></div><div class="${result.review_cells + result.issue_count ? 'attention' : ''}"><strong>${result.review_cells + result.issue_count}</strong><span>Проверить</span></div></div>
        ${note ? `<p>${note}</p>` : ''}
        <div class="academic-modal-actions"><button class="primary-button" type="button" data-academic-finish>Открыть сводку</button></div>
      </div>`);
  } catch (error) {
    if (request === academicState.importRequest) modalError(form, error.message);
  } finally {
    form.inert = false;
    submit.disabled = false;
    submit.textContent = label;
    form.removeAttribute('aria-busy');
  }
}

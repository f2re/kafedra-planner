import { $ap, canCorrect, esc, focusHeading, gradeLabel, modalError, submitAcademic } from './academic-performance-state.js';

function grid(items, discipline, editing) {
  const topics = new Map();
  const students = new Map();
  for (const item of items) {
    if (!topics.has(item.column_no)) topics.set(item.column_no, item.topic || discipline);
    if (!students.has(item.row_no)) students.set(item.row_no, new Map());
    students.get(item.row_no).set(item.column_no, item);
  }
  const columns = [...topics].sort(([a], [b]) => a - b);
  if (!items.length) return '<div class="academic-empty">Не найдены строки со студентами. Проверьте настройки столбцов.</div>';
  return `<div class="academic-grade-scroll" tabindex="0" role="region" aria-label="Оценки группы">
    <table class="academic-grade-table"><thead><tr><th scope="col">ФИО</th>
      ${columns.map(([, title]) => `<th scope="col">${esc(title)}</th>`).join('')}
    </tr></thead><tbody>${[...students.values()].map(row => {
      const first = row.values().next().value;
      const name = first.display_name;
      const cell = first.student_cell_address;
      const addresses = first.student_cells?.join(', ') || cell;
      const original = first.original_name && first.original_name !== name ? ` · в файле «${first.original_name}»` : '';
      return `<tr><th scope="row">
        ${editing && cell
          ? `<input aria-label="ФИО, строка ${first.row_no}" data-academic-correction="${esc(cell)}" value="${esc(name)}" required>`
          : esc(name)}
        <small>${esc(addresses)}${esc(original)}</small>
      </th>${columns.map(([column, title]) => {
        const item = row.get(column);
        if (!item) return '<td>—</td>';
        const value = item.corrected_value ?? item.raw_value ?? '';
        const source = item.original_value ?? item.raw_value;
        const changed = source != null && source !== value ? ` · в файле «${source || 'пусто'}»` : '';
        const label = item.status === 'empty' ? 'Нет оценки' : gradeLabel(item.grade_category, value);
        return `<td data-status="${esc(item.status)}">
          ${editing
            ? `<input aria-label="${esc(name + ' · ' + title)}" data-academic-correction="${esc(item.cell_address)}" value="${esc(value)}">`
            : `<strong title="${esc(label)}">${esc(value || '—')}</strong>`}
          <small>${esc(item.cell_address + changed)}</small>
          ${item.status === 'needs_review' ? `<small class="academic-review">${esc(item.review_message || 'Проверить')}</small>` : ''}
        </td>`;
      }).join('')}</tr>`;
    }).join('')}</tbody></table>
  </div>`;
}

export function renderGradeDetails(target, run, data, onSaved) {
  const mayEdit = canCorrect(run) && data.items.length > 0;
  const profile = run.profile;
  const sheet = data.items[0]?.sheet_name || profile?.mapping?.sheetName;
  target.innerHTML = `
    <header class="academic-modal-head">
      <div><span>${esc(run.group_code)} · ${esc(run.academic_year)} · ${run.semester} семестр</span>
      <h3 id="academic-details-title">${esc(data.discipline.name)}</h3></div>
      <button class="icon-button" aria-label="Закрыть" type="button" data-academic-details-close>×</button>
    </header>
    <form class="academic-panel-form">
      <div class="academic-modal-body academic-student-list"></div>
      <div class="academic-modal-actions">
        <p class="academic-inline-error hidden" data-academic-error role="alert"></p>
        <small>Лист «${esc(sheet)}»</small>
        ${mayEdit ? `<button type="button" class="secondary-button" data-academic-edit-grades>Исправить ФИО и оценки</button>
          <button type="submit" class="primary-button" hidden>Сохранить изменения</button>` : ''}
      </div>
    </form>`;
  const form = $ap('form', target);
  const list = $ap('.academic-student-list', form);
  const edit = $ap('[data-academic-edit-grades]', form);
  const submit = $ap('button[type="submit"]', form);
  list.innerHTML = grid(data.items, data.discipline.name, false);
  focusHeading(target);
  if (!mayEdit) return;
  edit.onclick = () => {
    const editing = submit.hidden;
    const { scrollLeft, scrollTop } = $ap('.academic-grade-scroll', list);
    list.innerHTML = grid(data.items, data.discipline.name, editing);
    const next = $ap('.academic-grade-scroll', list);
    next.scrollTo(scrollLeft, scrollTop);
    edit.textContent = editing ? 'Отмена' : 'Исправить ФИО и оценки';
    submit.hidden = !editing;
    modalError(form, '');
    if (editing) {
      const pending = next.querySelector('[data-status="needs_review"] input');
      pending?.focus({ preventScroll: true });
      pending?.scrollIntoView({ block: 'center', inline: 'center' });
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.hidden || submit.disabled) return;
    const changes = {};
    for (const field of form.querySelectorAll('[data-academic-correction]')) {
      if (field.value.trim() !== field.defaultValue) changes[field.dataset.academicCorrection] = field.value.trim();
    }
    if (!Object.keys(changes).length) return edit.click();
    modalError(form, '');
    edit.disabled = submit.disabled = true;
    submit.textContent = 'Сохраняем…';
    try {
      const next = await submitAcademic({
        documentId: run.source_document_id, sourceDocumentVersionId: run.source_document_version_id,
        sourceRevision: profile.sourceRevision,
        replacesImportId: run.id, profile: profile.mapping, metadata: profile.metadata,
        corrections: { ...profile.corrections, ...changes }
      });
      await onSaved(next);
    } catch (error) {
      modalError(form, error.message);
    } finally {
      submit.textContent = 'Сохранить изменения';
      edit.disabled = submit.disabled = false;
    }
  };
}

import { openWorkInspector } from './ux-base.js';

const standaloneAssignmentState = {
  assignmentId: null,
  assignment: null,
  documents: [],
  openSequence: 0,
  documentsSequence: 0,
  pendingProgress: new Set()
};

const $sa = (selector, root = document) => root.querySelector(selector);

function escapeStandalone(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

async function standaloneApi(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
  return data;
}

function ensureStandaloneStyles() {
  if ($sa('#standalone-assignment-next-styles')) return;
  const link = document.createElement('link');
  link.id = 'standalone-assignment-next-styles';
  link.rel = 'stylesheet';
  link.href = '/standalone-assignment-next.css';
  document.head.append(link);
}

function assignmentStatus(value) {
  return {
    open: 'К выполнению',
    in_progress: 'В работе',
    overdue: 'Просрочено',
    submitted: 'В работе · материал приложен',
    rework: 'На доработке',
    returned: 'В работе',
    completed: 'Выполнено',
    cancelled: 'Отменено'
  }[value] || value || 'Состояние не указано';
}

function dateLabel(value) {
  if (!value) return 'не указана';
  const date = new Date(`${String(value).slice(0, 10)}T09:00:00`);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

function executorSummary(assignment) {
  const rows = assignment.executors || [];
  const executors = rows
    .filter((item) => ['executor', 'coexecutor'].includes(item.role))
    .map((item) => item.display_name || item.executor_raw)
    .filter(Boolean);
  const controller = rows.find((item) => item.role === 'controller');
  return {
    executors: executors.length ? executors.join(', ') : 'не назначены',
    controller: controller?.display_name || controller?.executor_raw || 'не назначен'
  };
}

function documentOptions(documents) {
  return [
    '<option value="">Выберите ранее загруженный документ</option>',
    ...documents.map((item) => `<option value="${escapeStandalone(item.id)}">${escapeStandalone(item.title || item.original_name)}</option>`)
  ].join('');
}

function updateHistory(assignment) {
  if (!(assignment.updates || []).length) {
    return '<div class="standalone-empty">Отметок пока нет.</div>';
  }
  return `<ol class="standalone-history">${assignment.updates.map((item) => `
    <li>
      <div><strong>${escapeStandalone(assignmentStatus(item.status))}</strong><span>${escapeStandalone(item.actor_name || 'Сотрудник')}</span></div>
      <div><span>${item.progress_percent === null || item.progress_percent === undefined ? 'Готовность не указана' : `${Number(item.progress_percent)}%`}</span><time>${escapeStandalone(String(item.created_at || '').replace('T', ' ').replace('Z', ' UTC'))}</time></div>
      ${item.note ? `<p>${escapeStandalone(item.note)}</p>` : ''}
    </li>`).join('')}</ol>`;
}

function evidenceHistory(assignment) {
  if (!(assignment.reports || []).length) {
    return '<div class="standalone-empty">Подтверждающие материалы не приложены. Это не мешает завершить задачу.</div>';
  }
  return `<div class="standalone-reports">${assignment.reports.map((item) => `
    <a href="/api/documents/${encodeURIComponent(item.document_id)}/content?variant=original" target="_blank" rel="noopener">
      <span><strong>${escapeStandalone(item.document_title || item.original_name || 'Материал')}</strong><small>${escapeStandalone(item.note || 'Подтверждающий материал')}</small></span>
      <span aria-hidden="true">↗</span>
    </a>`).join('')}</div>`;
}

function planSource(assignment) {
  const evidence = assignment.evidence || {};
  return {
    planId: assignment.restrictedSource ? null : assignment.plan_id || evidence.planId || null,
    planItemId: evidence.planItemId || null
  };
}

function progressActions(assignment) {
  if (assignment.status === 'cancelled') {
    return '<span class="standalone-muted">Отменённую задачу нельзя изменять.</span>';
  }
  if (assignment.status === 'completed') {
    return '<button class="secondary-button" name="action" value="reopen" type="submit">Вернуть в работу</button>';
  }
  return `
    <button class="primary-button" name="action" value="complete" type="submit">Выполнено</button>
    <button class="quiet-button" name="action" value="note" type="submit">Сохранить заметку</button>`;
}

function renderStandaloneAssignment(assignment, documents, message = '') {
  const inspector = $sa('#ux-inspector');
  const body = $sa('#ux-inspector-body');
  const actions = $sa('#ux-inspector-actions');
  if (!inspector || !body || !actions) return;
  const names = executorSummary(assignment);
  const source = planSource(assignment);
  const personal = assignment.evidence?.provenance === 'manual' && assignment.evidence.createdBy === window.kafedraAuthContext?.user?.person?.id;
  const label = source.planId || assignment.plan_item_id ? 'Задача из плана' : personal ? 'Своя задача' : 'Поручение';
  const latestProgress = assignment.updates?.find((item) => item.progress_percent !== null && item.progress_percent !== undefined)?.progress_percent
    ?? (assignment.status === 'completed' ? 100 : 0);
  const evidenceLocked = assignment.status === 'cancelled';

  openWorkInspector('Выполнение задачи', 'Поручения', `<div id="standalone-assignment-inspector" class="standalone-assignment" data-assignment-id="${escapeStandalone(assignment.id)}">
    <section class="inspector-section standalone-assignment-summary">
      <div class="eyebrow">${label}</div>
      <h2>${escapeStandalone(assignment.title)}</h2>
      ${assignment.instruction_text && assignment.instruction_text !== assignment.title ? `<p>${escapeStandalone(assignment.instruction_text)}</p>` : ''}
      <dl class="standalone-facts">
        <div><dt>Состояние</dt><dd>${escapeStandalone(assignmentStatus(assignment.status))}</dd></div>
        <div><dt>Начало</dt><dd>${escapeStandalone(dateLabel(assignment.starts_at))}</dd></div>
        <div><dt>Срок</dt><dd>${escapeStandalone(dateLabel(assignment.due_date))}</dd></div>
        <div><dt>Исполнители</dt><dd>${escapeStandalone(names.executors)}</dd></div>
        <div><dt>Координатор</dt><dd>${escapeStandalone(names.controller)}</dd></div>
        <div><dt>Результат</dt><dd>${escapeStandalone(assignment.expected_result || 'не указан')}</dd></div>
      </dl>
      ${message ? `<div class="standalone-success" role="status">${escapeStandalone(message)}</div>` : ''}
    </section>

    <article class="work-assignment standalone-work-assignment" data-assignment-id="${escapeStandalone(assignment.id)}">
      <header><strong>Выполнение</strong><span>${escapeStandalone(dateLabel(assignment.due_date))}</span></header>
      <div class="work-executors">Ответственный: ${escapeStandalone(names.executors)} · ${escapeStandalone(assignmentStatus(assignment.status))}</div>

      <section class="standalone-section">
        <div class="standalone-section-head"><div><strong>Состояние задачи</strong><span>Для завершения достаточно одного действия. Согласование не требуется.</span></div></div>
        <form data-standalone-progress-form data-assignment-id="${escapeStandalone(assignment.id)}">
          <div class="standalone-form-grid">
            <label class="field"><span>Готовность, %</span><input name="progressPercent" type="number" min="0" max="100" value="${Number(latestProgress)}" ${assignment.status === 'cancelled' ? 'disabled' : ''}></label>
            <label class="field standalone-full"><span>Заметка, необязательно</span><textarea name="note" rows="2" placeholder="Краткий комментарий" ${assignment.status === 'cancelled' ? 'disabled' : ''}></textarea></label>
          </div>
          <div class="standalone-actions">${progressActions(assignment)}<span data-standalone-progress-error role="alert"></span></div>
        </form>
        ${updateHistory(assignment)}
      </section>

      <section class="standalone-section">
        <div class="standalone-section-head"><div><strong>Подтверждающие материалы</strong><span>Необязательно. Файл не влияет на состояние задачи.</span></div></div>
        <form data-standalone-report-form data-assignment-id="${escapeStandalone(assignment.id)}">
          <label class="field"><span>Документ из системы</span><select name="documentId" ${evidenceLocked || !documents.length ? 'disabled' : ''}>${documentOptions(documents)}</select></label>
          <div class="standalone-actions"><span data-standalone-documents-status role="status"></span><button type="button" class="quiet-button" data-standalone-documents-retry>Обновить список</button></div>
          <label class="field"><span>Новый файл</span><input name="file" type="file" accept=".pdf,.docx,.odt,.txt,.md,.png,.jpg,.jpeg,.tif,.tiff" ${evidenceLocked ? 'disabled' : ''}></label>
          <label class="field"><span>Комментарий, необязательно</span><textarea name="note" rows="2" placeholder="Что подтверждает материал" ${evidenceLocked ? 'disabled' : ''}></textarea></label>
          <p class="standalone-upload-state hidden" data-standalone-upload-state></p>
          <div class="standalone-actions"><button class="secondary-button" type="submit" ${evidenceLocked ? 'disabled' : ''}>Приложить материал</button><span data-standalone-report-error role="alert"></span></div>
        </form>
        ${evidenceHistory(assignment)}
      </section>
    </article>
  </div>`);

  const sourceDocId = !assignment.restrictedSource && (assignment.source_ref?.documentId || assignment.source_document_id);
  const actionButtons = [];
  if (sourceDocId) {
    actionButtons.push('<button type="button" class="secondary-button source-fragment-link-btn" data-standalone-open-fragment>Фрагмент в документе</button>');
  }
  if (source.planId) {
    actionButtons.push(`<button type="button" class="secondary-button" data-open-plan-source="${escapeStandalone(source.planId)}">Открыть исходный план</button>`);
  }
  actions.innerHTML = actionButtons.join('');

  if (sourceDocId && window.kafedraSourceLinks?.renderInlineProvenance) {
    const sourceRef = assignment.source_ref || {
      domainKind: 'assignment',
      domainId: assignment.id,
      parentKind: source.planId ? 'plan' : 'assignment',
      parentId: source.planId || assignment.id,
      parentLabel: assignment.plan_title || 'Задача из плана',
      documentId: sourceDocId,
      locator: assignment.evidence?.locator || {},
      rawExcerpt: assignment.instruction_text || assignment.title
    };
    const summaryEl = $sa('.standalone-assignment-summary', body);
    window.kafedraSourceLinks.renderInlineProvenance(summaryEl, sourceRef, {
      title: assignment.title,
      itemTitle: assignment.title,
      returnCallback: () => openStandaloneAssignment(assignment.id, '', { isCurrent: () => true })
    });
  }
}

async function findAssignment(assignmentId) {
  return standaloneApi(`/api/assignments/${encodeURIComponent(assignmentId)}`);
}

async function openStandaloneAssignment(assignmentId, message = '', options = {}) {
  const sequence = ++standaloneAssignmentState.openSequence;
  const assignment = options.assignment?.id === assignmentId ? options.assignment : await findAssignment(assignmentId);
  if (sequence !== standaloneAssignmentState.openSequence || (options.isCurrent && !options.isCurrent())) return true;
  if (!assignment || (assignment.directive_id && !assignment.restrictedSource)) return false;
  standaloneAssignmentState.assignmentId = assignmentId;
  standaloneAssignmentState.assignment = assignment;
  standaloneAssignmentState.documents = [];
  renderStandaloneAssignment(assignment, [], message);
  loadStandaloneDocuments();
  return true;
}

async function loadStandaloneDocuments() {
  const sequence = ++standaloneAssignmentState.documentsSequence;
  const form = $sa('[data-standalone-report-form]');
  if (!form) return;
  const select = $sa('[name="documentId"]', form);
  const hint = $sa('[data-standalone-documents-status]', form);
  const retry = $sa('[data-standalone-documents-retry]', form);
  hint.textContent = 'Загружаем список документов…';
  retry.disabled = true;
  try {
    const response = await standaloneApi('/api/documents?limit=500');
    if (!form.isConnected || sequence !== standaloneAssignmentState.documentsSequence) return;
    const selected = select.value;
    standaloneAssignmentState.documents = response.items || [];
    select.innerHTML = documentOptions(standaloneAssignmentState.documents);
    select.value = selected;
    select.disabled = standaloneAssignmentState.assignment?.status === 'cancelled' || !standaloneAssignmentState.documents.length;
    hint.textContent = standaloneAssignmentState.documents.length ? '' : 'Загруженных документов пока нет. Можно приложить новый файл.';
  } catch {
    if (!form.isConnected || sequence !== standaloneAssignmentState.documentsSequence) return;
    select.disabled = true;
    hint.textContent = 'Список документов недоступен. Выполнение задачи и загрузка нового файла доступны.';
  } finally {
    if (form.isConnected && sequence === standaloneAssignmentState.documentsSequence) retry.disabled = false;
  }
}

function showConfirmedAssignment(form, assignment, message, preserveMaterial = false) {
  if (!form.isConnected || $sa('#ux-inspector')?.classList.contains('hidden')) return;
  const material = preserveMaterial ? $sa('[data-standalone-report-form]') : null;
  standaloneAssignmentState.assignment = assignment;
  renderStandaloneAssignment(assignment, standaloneAssignmentState.documents, message);
  if (material) $sa('[data-standalone-report-form]')?.replaceWith(material);
  else loadStandaloneDocuments();
}

function refreshWorkAfterSave(assignmentId) {
  const root = $sa('#standalone-assignment-inspector');
  const receipt = root?.dataset.assignmentId === assignmentId ? $sa('.standalone-success', root) : null;
  // Only this save's receipt may receive an error from the subsequent refresh.
  function onWorkRefreshFailed() {
    if (receipt?.isConnected) {
      receipt.textContent += ' Список поручений недоступен, сохранённый результат не отменён.';
    }
  }
  window.dispatchEvent(new CustomEvent('kafedra:work-updated', { detail: { onWorkRefreshFailed } }));
}

function localFileKey(prefix, assignmentId, file) {
  return `${prefix}:${assignmentId}:${file.name}:${file.size}:${file.lastModified}`;
}

async function uploadStandaloneFile(assignmentId, file) {
  return standaloneApi('/api/documents', {
    method: 'POST',
    headers: {
      'content-type': file.type || 'application/octet-stream',
      'x-file-name': encodeURIComponent(file.name),
      'x-document-type': 'report',
      'idempotency-key': localFileKey('assignment-evidence', assignmentId, file)
    },
    body: file
  });
}

function setFormError(form, selector, message) {
  const target = $sa(selector, form);
  if (target) target.textContent = message || '';
}

async function saveStandaloneProgress(form, submitter) {
  const assignmentId = form.dataset.assignmentId;
  if (standaloneAssignmentState.pendingProgress.has(assignmentId)) return;
  standaloneAssignmentState.pendingProgress.add(assignmentId);
  const buttons = [...form.querySelectorAll('button[type="submit"]')];
  setFormError(form, '[data-standalone-progress-error]', '');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const data = new FormData(form);
    const action = submitter?.value || 'note';
    const currentStatus = standaloneAssignmentState.assignment?.status || 'open';
    const status = action === 'complete'
      ? 'completed'
      : action === 'reopen'
        ? 'open'
        : currentStatus;
    const requestedProgress = Number(data.get('progressPercent'));
    const progressPercent = status === 'completed'
      ? 100
      : Number.isFinite(requestedProgress) && !(action === 'reopen' && requestedProgress === 100)
        ? Math.max(0, Math.min(100, requestedProgress))
        : null;
    const confirmed = await standaloneApi(`/api/assignments/${encodeURIComponent(assignmentId)}/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        status,
        progressPercent,
        note: String(data.get('note') || '').trim() || null
      })
    });
    const message = action === 'complete'
      ? 'Задача выполнена. План, календарь и «План / факт» обновлены сразу.'
      : action === 'reopen'
        ? 'Задача возвращена в работу.'
        : 'Заметка сохранена.';
    showConfirmedAssignment(form, confirmed, message, true);
    refreshWorkAfterSave(assignmentId);
  } catch (error) {
    setFormError(form, '[data-standalone-progress-error]', error.message);
    buttons.forEach((button) => { button.disabled = false; });
  } finally {
    standaloneAssignmentState.pendingProgress.delete(assignmentId);
  }
}

async function saveStandaloneEvidence(form) {
  const button = $sa('button[type="submit"]', form);
  const uploadState = $sa('[data-standalone-upload-state]', form);
  setFormError(form, '[data-standalone-report-error]', '');
  if (button) button.disabled = true;
  try {
    const data = new FormData(form);
    const file = data.get('file');
    let documentId = form.dataset.uploadedDocumentId || String(data.get('documentId') || '');
    if (!documentId && file instanceof File && file.size > 0) {
      const uploaded = await uploadStandaloneFile(form.dataset.assignmentId, file);
      documentId = uploaded.documentId;
      form.dataset.uploadedDocumentId = documentId;
      if (uploadState) {
        uploadState.textContent = 'Файл сохранён. При повторе он не будет загружен второй раз.';
        uploadState.classList.remove('hidden');
      }
    }
    if (!documentId) throw new Error('Выберите документ или приложите новый файл.');
    const confirmed = await standaloneApi(`/api/assignments/${encodeURIComponent(form.dataset.assignmentId)}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        documentId,
        note: String(data.get('note') || '').trim() || null
      })
    });
    showConfirmedAssignment(form, confirmed, 'Материал приложен. Состояние задачи не изменилось.');
    refreshWorkAfterSave(form.dataset.assignmentId);
  } catch (error) {
    setFormError(form, '[data-standalone-report-error]', error.message);
    if (form.dataset.uploadedDocumentId && uploadState) {
      uploadState.textContent = 'Файл уже сохранён. Исправьте ошибку и повторите только привязку.';
      uploadState.classList.remove('hidden');
    }
    if (button) button.disabled = false;
  }
}

document.addEventListener('click', (event) => {
  if (event.target.closest('[data-standalone-documents-retry]')) loadStandaloneDocuments();
  if (event.target.closest('[data-standalone-open-fragment]') && standaloneAssignmentState.assignment) {
    const a = standaloneAssignmentState.assignment;
    const source = planSource(a);
    const sourceDocId = a.source_ref?.documentId || a.source_document_id;
    if (sourceDocId && window.kafedraSourceLinks?.openFragment) {
      const sourceRef = a.source_ref || {
        domainKind: 'assignment',
        domainId: a.id,
        parentKind: source.planId ? 'plan' : 'assignment',
        parentId: source.planId || a.id,
        parentLabel: a.plan_title || 'Задача из плана',
        documentId: sourceDocId,
        locator: a.evidence?.locator || {},
        rawExcerpt: a.instruction_text || a.title
      };
      window.kafedraSourceLinks.openFragment(sourceRef, {
        title: a.title,
        itemTitle: a.title,
        returnCallback: () => openStandaloneAssignment(a.id, '', { isCurrent: () => true })
      });
    }
  }
}, true);

document.addEventListener('submit', (event) => {
  const progress = event.target.closest('[data-standalone-progress-form]');
  if (progress) {
    event.preventDefault();
    event.stopImmediatePropagation();
    saveStandaloneProgress(progress, event.submitter);
    return;
  }
  const evidence = event.target.closest('[data-standalone-report-form]');
  if (evidence) {
    event.preventDefault();
    event.stopImmediatePropagation();
    saveStandaloneEvidence(evidence);
  }
}, true);

window.addEventListener('kafedra-auth-changed', () => {
  standaloneAssignmentState.openSequence += 1;
  standaloneAssignmentState.documentsSequence += 1;
  standaloneAssignmentState.assignmentId = null;
  standaloneAssignmentState.assignment = null;
  standaloneAssignmentState.documents = [];
});

ensureStandaloneStyles();
window.kafedraOpenStandaloneAssignment = openStandaloneAssignment;

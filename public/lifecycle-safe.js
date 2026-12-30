const lifecycleState = {
  documentMode: 'active',
  documentQuery: '',
  planMode: 'active',
  searchTimer: null
};

const $l = (selector, root = document) => root.querySelector(selector);
const $$l = (selector, root = document) => [...root.querySelectorAll(selector)];

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

async function api(path, options = {}) {
  const response = await window.fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
  return data;
}

function documentTypeLabel(value) {
  return {
    unknown: 'Вид не определён',
    academic_performance: 'Ведомость группы',
    plan: 'План работы',
    department_plan: 'План кафедры',
    faculty_plan: 'План факультета',
    personal_plan: 'Личный план',
    unit_plan: 'План подразделения',
    organization_plan: 'План организации',
    directive: 'Распоряжение',
    order: 'Приказ',
    decree: 'Указ',
    department_protocol: 'Протокол кафедры',
    protocol: 'Протокол',
    report: 'Отчёт',
    nir_report: 'Отчёт НИР',
    article: 'Научный материал',
    science: 'Научный материал',
    custom_document: 'Пользовательский документ',
    other: 'Другой документ'
  }[value] || 'Другой документ';
}

function lifecycleLabel(item) {
  if (item.lifecycle_status === 'deleted' || item.status === 'deleted') return 'Корзина';
  const archived = item.lifecycle_status === 'archived' || item.status === 'archived';
  if (!archived) return 'В работе';
  return item.replacement_document_id || item.replacement_plan_id ? 'Заменён' : 'Архив';
}

function dateLabel(value) {
  if (!value) return 'не указано';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric'
  }).format(date);
}

function ensureUi() {
  if (!$l('#lifecycle-next-styles')) {
    const link = document.createElement('link');
    link.id = 'lifecycle-next-styles';
    link.rel = 'stylesheet';
    link.href = '/lifecycle-next.css';
    document.head.append(link);
  }

  const documentsPanel = $l('[data-view-panel="documents"]');
  if (documentsPanel && !$l('#document-purpose-guide', documentsPanel)) {
    $l('.section-heading', documentsPanel)?.insertAdjacentHTML('afterend', `
      <section id="document-purpose-guide" class="lifecycle-purpose-grid" aria-label="Как использовать документы">
        <article><span class="lifecycle-purpose-icon">①</span><div><strong>Основание</strong><p>Приказ или распоряжение превращается в поручения, исполнителей и сроки.</p><small>Пример: «Приказ № 17 о подготовке отчёта»</small></div></article>
        <article><span class="lifecycle-purpose-icon">②</span><div><strong>План</strong><p>План кафедры разбирается на мероприятия и контрольные даты.</p><small>Пример: «План работы на 2026/27 учебный год»</small></div></article>
        <article><span class="lifecycle-purpose-icon">③</span><div><strong>Результат</strong><p>Отчёт, справка или скан остаётся доказательством выполнения.</p><small>Пример: «Отчёт по НИР за 2026 год»</small></div></article>
      </section>
      <div id="document-lifecycle-toolbar" class="lifecycle-toolbar">
        <label class="lifecycle-search"><span aria-hidden="true">⌕</span><input type="search" placeholder="Название или имя файла" aria-label="Поиск документов"></label>
        <div class="lifecycle-segmented" role="group" aria-label="Состояние документов">
          <button type="button" data-document-lifecycle="active">В работе</button>
          <button type="button" data-document-lifecycle="archived">Архив</button>
          <button type="button" data-document-lifecycle="deleted">Корзина</button>
        </div>
      </div>
    `);
  }

  const plansPanel = $l('[data-view-panel="plans"]');
  if (plansPanel && !$l('#plans-lifecycle-guide', plansPanel)) {
    $l('.plans-heading', plansPanel)?.insertAdjacentHTML('afterend', `
      <section id="plans-lifecycle-guide" class="lifecycle-plan-flow">
        <div><span>1</span><strong>Создайте или загрузите план</strong><small>Файл можно импортировать, новый план — собрать вручную.</small></div>
        <i aria-hidden="true">→</i>
        <div><span>2</span><strong>Проверьте мероприятия</strong><small>Исправьте даты, назначьте сотрудников и добавьте документы.</small></div>
        <i aria-hidden="true">→</i>
        <div><span>3</span><strong>Контролируйте выполнение</strong><small>Календарь и поручения сохраняют ссылку на исходный пункт.</small></div>
      </section>
    `);
    $l('.plans-filterbar', plansPanel)?.insertAdjacentHTML('beforeend', `
      <select id="plans-lifecycle-status" aria-label="Состояние планов">
        <option value="active">В работе</option>
        <option value="archived">Архив</option>
        <option value="deleted">Корзина</option>
      </select>
    `);
  }

  if (!$l('#lifecycle-modal')) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="lifecycle-modal-backdrop" class="lifecycle-modal-backdrop hidden"></div>
      <section id="lifecycle-modal" class="lifecycle-modal hidden" role="dialog" aria-modal="true"></section>
    `);
  }
  renderControls();
}

function renderControls() {
  $$l('[data-document-lifecycle]').forEach((button) => {
    const active = button.dataset.documentLifecycle === lifecycleState.documentMode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const input = $l('#document-lifecycle-toolbar input');
  if (input && input.value !== lifecycleState.documentQuery) input.value = lifecycleState.documentQuery;
  const planStatus = $l('#plans-lifecycle-status');
  if (planStatus) planStatus.value = lifecycleState.planMode;
}

function showModal(html) {
  ensureUi();
  $l('#lifecycle-modal').innerHTML = html;
  $l('#lifecycle-modal').classList.remove('hidden');
  $l('#lifecycle-modal-backdrop').classList.remove('hidden');
  document.body.classList.add('lifecycle-modal-open');
}

function closeModal() {
  $l('#lifecycle-modal')?.classList.add('hidden');
  $l('#lifecycle-modal-backdrop')?.classList.add('hidden');
  document.body.classList.remove('lifecycle-modal-open');
}

function notice(message) {
  const planNotice = $l('[data-view-panel="plans"].active') && $l('#plans-notice');
  if (planNotice) {
    $l('span', planNotice).textContent = message;
    $l('button', planNotice)?.classList.add('hidden');
    planNotice.classList.remove('hidden');
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => planNotice.classList.add('hidden'), 5000);
    return;
  }
  const toast = $l('#toast');
  if (toast) {
    toast.textContent = message;
    toast.classList.remove('hidden');
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => toast.classList.add('hidden'), 5000);
  }
}

function typeOptions(selected) {
  const values = [
    ['unknown', 'Вид не определён'],
    ['academic_performance', 'Ведомость группы'],
    ['department_plan', 'План кафедры'],
    ['faculty_plan', 'План факультета'],
    ['personal_plan', 'Личный план'],
    ['directive', 'Распоряжение'],
    ['order', 'Приказ'],
    ['decree', 'Указ'],
    ['department_protocol', 'Протокол кафедры'],
    ['report', 'Отчёт'],
    ['nir_report', 'Отчёт НИР'],
    ['article', 'Научный материал'],
    ['custom_document', 'Пользовательский документ'],
    ['other', 'Другой документ']
  ];
  if (selected && !values.some(([value]) => value === selected)) values.push([selected, documentTypeLabel(selected)]);
  return values.map(([value, label]) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${label}</option>`).join('');
}

async function openDocumentEditor(id) {
  const item = await api(`/api/documents/${encodeURIComponent(id)}`);
  showModal(`
    <header class="lifecycle-modal-head"><div><span>Документ</span><h3>Название и вид</h3></div><button class="icon-button" type="button" data-lifecycle-close>×</button></header>
    <form id="lifecycle-document-edit-form" class="lifecycle-modal-body" data-document-id="${esc(item.id)}">
      <label class="field"><span>Название в системе</span><input name="title" value="${esc(item.title)}" required></label>
      <label class="field"><span>Для чего этот документ</span><select name="documentType">${typeOptions(item.document_type)}</select></label>
      <p class="lifecycle-helper">Исходное имя файла и его содержимое не изменятся.</p>
      <div class="lifecycle-modal-actions"><button class="secondary-button" type="button" data-lifecycle-close>Отмена</button><button class="primary-button" type="submit">Сохранить</button></div>
    </form>
  `);
}

async function openPlanEditor(id) {
  const item = await api(`/api/plans/${encodeURIComponent(id)}`);
  showModal(`
    <header class="lifecycle-modal-head"><div><span>План</span><h3>Переименовать план</h3></div><button class="icon-button" type="button" data-lifecycle-close>×</button></header>
    <form id="lifecycle-plan-edit-form" class="lifecycle-modal-body" data-plan-id="${esc(item.id)}">
      <label class="field"><span>Название</span><input name="title" value="${esc(item.title)}" required></label>
      <p class="lifecycle-helper">Пункты, календарные записи и поручения сохранят свои связи.</p>
      <div class="lifecycle-modal-actions"><button class="secondary-button" type="button" data-lifecycle-close>Отмена</button><button class="primary-button" type="submit">Сохранить</button></div>
    </form>
  `);
}

function impactRows(kind, impact) {
  const rows = kind === 'directive' ? [
    ['Поручения', impact.assignments],
    ['Активные поручения', impact.activeAssignments],
    ['Календарные записи', impact.calendarItems],
    ['Материалы', impact.materials]
  ] : kind === 'document' ? [
    ['Ведомости', impact.gradeImports],
    ['Пункты распоряжений', impact.directiveAssignments],
    ['Версии исходника', impact.versions],
    ['Планы', impact.plans],
    ['Пункты планов', impact.planItems],
    ['Календарные записи', impact.calendarItems],
    ['Поручения', impact.assignments],
    ['Активные поручения', impact.activeAssignments],
    ['Распоряжения', impact.directives],
    ['Заседания', impact.meetings],
    ['Шаблоны', Number(impact.extractionTemplates || 0) + Number(impact.planTemplates || 0)],
    ['Отчётные связи', impact.assignmentReports],
    ['Научные записи', impact.scientificRecords],
    ['Сопроводительные документы', impact.supportingDocuments]
  ] : [
    ['Пункты плана', impact.items],
    ['Выполнено пунктов', impact.completedItems],
    ['Календарные записи', impact.calendarItems],
    ['Поручения', impact.assignments],
    ['Активные поручения', impact.activeAssignments],
    ['Сопроводительные документы', impact.supportingDocuments],
    ['Вопросы заседаний', impact.agendaItems]
  ];
  return rows.filter(([, count]) => Number(count || 0) > 0)
    .map(([label, count]) => `<div><span>${esc(label)}</span><strong>${Number(count)}</strong></div>`).join('')
    || '<p class="lifecycle-helper">Связанных рабочих объектов пока нет.</p>';
}

const collections = { document: 'documents', plan: 'plans', directive: 'directive-archive' };
const names = { document: 'Документ', plan: 'План', directive: 'Распоряжение' };
const destinations = { active: 'в работе', archived: 'в архиве', deleted: 'в корзине' };

function documentListUrl() {
  const query = new URLSearchParams({ lifecycle: lifecycleState.documentMode, limit: '1000' });
  if (lifecycleState.documentQuery) query.set('q', lifecycleState.documentQuery);
  return `/api/documents?${query}`;
}

function emptyDocuments() {
  if (lifecycleState.documentQuery) return 'По вашему запросу ничего не найдено.';
  if (lifecycleState.documentMode === 'archived') return 'Архив пуст.';
  if (lifecycleState.documentMode === 'deleted') return 'Корзина пуста.';
  return 'Выберите один или несколько файлов. Разбор начнётся автоматически, а результаты появятся здесь.';
}

// Render each action with the same object that supplied the title. A later
// list request cannot change the target of an already visible row.
function controls(kind, item, placement = 'detail') {
  const row = placement === 'row';
  const status = item.lifecycle_status || item.status;
  const buttons = [];
  const style = row ? 'row-button' : 'secondary-button';
  function add(action, label) {
    const attr = row && kind !== 'document' ? 'data-lifecycle-list-' : 'data-lifecycle-';
    buttons.push(`<button type="button" class="${style}${action === 'delete' ? ' lifecycle-delete' : ''}"
      ${attr}${kind}-${action}="${esc(item.id)}" data-lifecycle-command="${action}" data-lifecycle-kind="${kind}"
      data-lifecycle-id="${esc(item.id)}">${label}</button>`);
  }
  if (kind === 'document') {
    if (row) add('open', 'Открыть');
    if (item.canEdit && status === 'active' && item.processing_status === 'failed') add('retry', 'Повторить распознавание');
    if (status === 'active' && item.document_type === 'academic_performance') {
      buttons.push(`<button type="button" class="${style}" data-open-grade-source="${esc(item.id)}" data-original-name="${esc(item.original_name)}">Открыть ведомость</button>`);
    }
  }
  if (item.canEdit && status === 'active' && (kind !== 'directive' || (row && item.canManage))) add('edit', 'Изменить');
  if (item.canManage) {
    if (status === 'active') add('archive', 'Архивировать');
    else add('restore', 'Восстановить');
    if (status !== 'deleted') add('delete', 'Удалить');
  }
  if (!buttons.length) return '';
  if (!row || kind === 'document') return buttons.join('');
  return `<div class="lifecycle-row-actions">${buttons.join('')}</div>`;
}

function documentBadge(item) {
  return `<span class="lifecycle-badge ${item.lifecycle_status === 'active' ? 'active' : 'archived'}">${esc(lifecycleLabel(item))}</span>
    ${item.replacement_title ? `<div class="lifecycle-replacement-line">Продолжение — ${esc(item.replacement_title)}</div>` : ''}`;
}

function documentInfo(item) {
  return `<section id="lifecycle-document-inspector" class="inspector-section" data-source-id="${esc(item.id)}" data-editable="${Boolean(item.canEdit)}">
    <div class="inspector-section-head"><h3>Состояние документа</h3>${documentBadge(item)}</div>
    ${item.replacement ? `<button class="secondary-button" type="button" data-inspector-document="${esc(item.replacement.id)}">Открыть продолжение</button>` : ''}
    ${item.archived_at ? `<p>${esc(dateLabel(item.archived_at))}${item.archive_reason ? ' · ' + esc(item.archive_reason) : ''}</p>` : ''}
    <div class="source-note">Архивирование не удаляет файл, версии и историю изменений. Документы из корзины можно восстановить.</div>
  </section>`;
}

function planControls(plan, row = false) {
  if (plan.source_document_id && plan.source_lifecycle_status !== 'active') {
    return row ? '' : `<div class="lifecycle-replacement-banner">Для работы с планом восстановите исходный документ.
      <button class="secondary-button" type="button" data-inspector-document="${esc(plan.source_document_id)}">К документу</button>
    </div>`;
  }
  const html = controls('plan', plan, row ? 'row' : 'detail');
  if (row || !plan.replacement) return html;
  return `<div class="lifecycle-replacement-banner">
    <div><strong>Этот план заменён</strong><span>Продолжение — «${esc(plan.replacement.title)}».</span></div>
    <button type="button" class="secondary-button" data-lifecycle-open-plan="${esc(plan.replacement.id)}">Открыть новый план</button>
  </div>${html}`;
}

function refresh(kind, status, id) {
  if (kind === 'document') {
    lifecycleState.documentMode = status;
    renderControls();
    window.kafedraSetView('documents');
  } else if (kind === 'plan') {
    lifecycleState.planMode = status;
    renderControls();
    $l('#plans-lifecycle-status').dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    window.dispatchEvent(new CustomEvent('directive-lifecycle-changed', { detail: { status, id } }));
  }
  window.dispatchEvent(new Event('kafedra:lifecycle-changed'));
}

let opening = 0;
async function confirmMove(kind, id, action) {
  const token = ++opening;
  const collection = collections[kind];
  const impact = await api(`/api/${collection}/${encodeURIComponent(id)}/impact`);
  const source = impact[kind];
  const deleting = action === 'delete';
  const replacement = !deleting && kind !== 'directive';
  const list = replacement ? await api(kind === 'document'
    ? '/api/documents?lifecycle=active&limit=1000'
    : '/api/plans?status=active&limit=1000') : null;
  if (token !== opening) return;
  const options = (list?.items || []).filter(item => item.id !== id);
  const destination = deleting ? 'в корзину' : 'в архив';
  const title = deleting ? 'Удалить' : 'Переместить в архив';
  showModal(`
    <header class="lifecycle-modal-head"><div><span>${names[kind]}</span><h3>${title}?</h3></div>
      <button class="icon-button" aria-label="Закрыть" type="button" data-lifecycle-close>×</button></header>
    <form id="lifecycle-${action}-form" class="lifecycle-modal-body" data-kind="${kind}" data-id="${esc(id)}" data-action="${action}" data-status="${esc(source.status)}">
      <p>«${esc(source.title)}» переместится ${destination}. Исходник и история сохранятся. Запись можно восстановить.</p>
      <section class="lifecycle-impact"><h4>Связанные данные</h4><div class="lifecycle-impact-grid">${impactRows(kind, impact)}</div>
        <p class="lifecycle-helper">Связанные пункты и сроки исчезнут из текущей работы до восстановления.</p>
      </section>
      ${replacement ? `<label class="field"><span>${kind === 'document' ? 'Новый документ' : 'Новый план'} <small>необязательно</small></span>
        <select name="${kind === 'document' ? 'replacementDocumentId' : 'replacementPlanId'}">
          <option value="">Без замены</option>
          ${options.map(item => `<option value="${esc(item.id)}">${esc(item.title)}${item.period_key ? ' · ' + esc(item.period_key) : ''}</option>`).join('')}
        </select></label>
        <small class="lifecycle-helper">Связи не переносятся молча. Замена добавит ссылку на новую запись.</small>
        <label class="field"><span>Причина <small>необязательно</small></span><textarea name="reason" rows="2" maxlength="1000"></textarea></label>` : ''}
      <div class="lifecycle-modal-actions"><button class="secondary-button" type="button" data-lifecycle-close>Отмена</button>
        <button class="primary-button${deleting ? ' lifecycle-trash-submit' : ''}" type="submit">${title}</button>
      </div>
    </form>
  `);
}

async function changeState(kind, id, action, body = {}) {
  const changed = await api(`/api/${collections[kind]}/${encodeURIComponent(id)}/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const status = changed.lifecycle_status || changed.status;
  closeModal();
  refresh(kind, status, id);
  notice(`${names[kind]} ${destinations[status]}.`);
}

async function submit(form) {
  const data = new FormData(form);
  if (form.dataset.action) {
    return changeState(form.dataset.kind, form.dataset.id, form.dataset.action,
      { ...Object.fromEntries(data), expectedStatus: form.dataset.status });
  }
  const kind = form.dataset.documentId ? 'document' : 'plan';
  const id = form.dataset.documentId || form.dataset.planId;
  await api(`/api/${collections[kind]}/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(data))
  });
  closeModal();
  refresh(kind, 'active', id);
  notice('Изменения сохранены.');
}

document.addEventListener('submit', async event => {
  const form = event.target.closest('#lifecycle-modal form');
  if (!form) return;
  event.preventDefault();
  if (form.hasAttribute('aria-busy')) return;
  form.setAttribute('aria-busy', 'true');
  const save = $l('[type="submit"]', form);
  save.disabled = true;
  try {
    await submit(form);
  } catch (error) {
    let feedback = $l('[role="alert"]', form);
    if (!feedback) {
      feedback = document.createElement('p');
      feedback.setAttribute('role', 'alert');
      $l('.lifecycle-modal-actions', form).before(feedback);
    }
    feedback.textContent = error.message;
  } finally {
    save.disabled = false;
    form.removeAttribute('aria-busy');
  }
}, true);

document.addEventListener('click', async event => {
  const mode = event.target.closest('[data-document-lifecycle]');
  if (mode) {
    lifecycleState.documentMode = mode.dataset.documentLifecycle;
    renderControls();
    return window.kafedraSetView('documents');
  }
  if (event.target.closest('[data-lifecycle-close]') || event.target === $l('#lifecycle-modal-backdrop')) return closeModal();
  const next = event.target.closest('[data-lifecycle-open-plan]');
  if (next) {
    lifecycleState.planMode = 'active';
    renderControls();
    return window.kafedraOpenPlan(next.dataset.lifecycleOpenPlan);
  }
  const button = event.target.closest('[data-lifecycle-command], [data-open-grade-source]');
  if (!button || button.disabled) return;
  const { lifecycleKind: kind, lifecycleCommand: action, lifecycleId: id, openGradeSource } = button.dataset;
  if (action === 'open') return $l('.document-open', button.closest('tr'))?.click();
  if (button.closest('#ux-inspector')) $l('#ux-inspector-close')?.click();
  button.disabled = true;
  try {
    if (openGradeSource) {
      await window.kafedraAcademicPerformance.openDocument(openGradeSource, button.dataset.originalName);
    } else if (action === 'retry') {
      await api(`/api/documents/${encodeURIComponent(id)}/reprocess`, { method: 'POST' });
      refresh('document', 'active', id);
      notice('Документ отправлен на повторное распознавание.');
    } else if (action === 'edit') {
      await ({ document: openDocumentEditor, plan: openPlanEditor, directive: window.kafedraEditDirective })[kind](id);
    } else if (action === 'restore') {
      await changeState(kind, id, action);
    } else {
      await confirmMove(kind, id, action);
    }
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
}, true);

document.addEventListener('input', event => {
  if (!event.target.closest('#document-lifecycle-toolbar input')) return;
  clearTimeout(lifecycleState.searchTimer);
  lifecycleState.documentQuery = event.target.value.trim();
  lifecycleState.searchTimer = setTimeout(() => window.kafedraSetView('documents'), 250);
}, true);

window.addEventListener('change', event => {
  if (event.target.id === 'plans-lifecycle-status') {
    lifecycleState.planMode = event.target.value;
    window.kafedraOpenPlan();
  }
  if (event.target.id === 'plans-upload-input' && event.target.files?.length) {
    lifecycleState.planMode = 'active';
    renderControls();
  }
}, true);

function beginDocumentUpload() {
  clearTimeout(lifecycleState.searchTimer);
  lifecycleState.documentMode = 'active';
  lifecycleState.documentQuery = '';
  renderControls();
}

window.addEventListener('kafedra:plan-open', () => {
  lifecycleState.planMode = 'active';
  renderControls();
});

window.addEventListener('kafedra:view-changed', () => {
  clearTimeout(lifecycleState.searchTimer);
  opening++;
});

window.kafedraLifecycle = {
  beginDocumentUpload, documentListUrl, documentTypeLabel, documentBadge, documentInfo, emptyDocuments, controls, planControls
};
ensureUi();

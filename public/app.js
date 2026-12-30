import { createAssistantSheet } from './assistant-sheet.js';

const state = {
  currentView: 'calendar',
  calendarMode: localStorage.getItem('kafedra-calendar-mode') || 'month',
  calendarDate: new Date(),
  calendarItems: [],
  tasks: [],
  documents: [],
  templates: [],
  reviewItems: [],
  refreshTimer: null,
  calendarLoadSequence: 0,
  template: {
    step: 1,
    source: null,
    fields: [],
    selectedLine: null,
    preview: null
  }
};

const viewMeta = {
  calendar: ['Календарь', 'Все события, задачи и контрольные сроки'],
  work: ['Поручения', 'Задачи из планов, распоряжений и регулярной работы'],
  plans: ['Планы', 'Рабочие планы, пункты, сроки и источники'],
  documents: ['Документы', 'Оригиналы, результаты обработки и создание шаблонов'],
  templates: ['Шаблоны', 'Один раз покажите поля — дальше система извлекает их сама'],
  review: ['Проверка данных', 'Только вопросы, которые требуют решения человека'],
  search: ['Поиск', 'Документы, решения, заседания и извлечённые поля']
};

const categoryLabels = {
  science: 'Наука',
  education: 'Образование',
  organizational: 'Организация',
  everyday: 'Повседневная'
};

const statusLabels = {
  queued: 'В очереди', extracting: 'Обработка', processed: 'Готово', needs_review: 'Нужна проверка', failed: 'Ошибка',
  open: 'Открыта', completed: 'Выполнено', confirmed: 'Подтверждено', proposed: 'Предложено', cancelled: 'Отменено'
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function safeSnippet(value) {
  return escapeHtml(value)
    .replaceAll('&lt;mark&gt;', '<mark>')
    .replaceAll('&lt;/mark&gt;', '</mark>');
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseCalendarDate(value) {
  if (!value) return null;
  const text = String(value);
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T09:00:00` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dateLabel(value, options = {}) {
  const date = parseCalendarDate(value);
  if (!date) return value || 'Дата не указана';
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: options.short ? 'short' : 'long',
    ...(options.year === false ? {} : { year: 'numeric' })
  }).format(date);
}

function shortWeekday(date) {
  return new Intl.DateTimeFormat('ru-RU', { weekday: 'short' }).format(date).replace('.', '');
}

function timeLabel(value) {
  if (!value || /^\d{4}-\d{2}-\d{2}$/.test(String(value))) return 'Весь день';
  const date = parseCalendarDate(value);
  return date ? new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date) : '';
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
  return data;
}

export function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.add('hidden'), 4200);
}

export function runCalendarLoad() {
  loadCalendar().catch((error) => toast(error.message || 'Не удалось обновить календарь.'));
}

window.addEventListener('kafedra:work-updated', () => {
  if ($('[data-view-panel="calendar"].active')) runCalendarLoad();
  loadNotifications().catch(error => toast(error.message));
});

function setView(view) {
  if (!viewMeta[view]) return;
  state.currentView = view;
  $$('.nav-item, .mobile-tab').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $$('[data-view-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.viewPanel === view));
  const [title, subtitle] = viewMeta[view];
  $('#page-title').textContent = title;
  $('#page-subtitle').textContent = subtitle;
  $('#calendar-mode-switch').classList.toggle('hidden', view !== 'calendar');
  document.body.classList.remove('mobile-sidebar-open');
  if (view === 'calendar') runCalendarLoad();
  if (view === 'work' && typeof window.loadWork === 'function') window.loadWork();
  if (view === 'documents') loadDocuments().catch(error => toast(error.message));
  if (view === 'templates') loadTemplates();
  if (view === 'review') loadReview();
  if (view === 'search') requestAnimationFrame(() => $('#search-input').focus());
  window.dispatchEvent(new CustomEvent('kafedra:view-changed', { detail: { view } }));
}

window.kafedraSetView = setView;

function setCalendarMode(mode, force = false) {
  if (!['month', 'week', 'tasks'].includes(mode)) return;
  const monthHidden = $('#month-view')?.classList.contains('hidden');
  const expectedMonthHidden = mode !== 'month';
  if (!force && state.calendarMode === mode && monthHidden === expectedMonthHidden) {
    return;
  }
  state.calendarMode = mode;
  localStorage.setItem('kafedra-calendar-mode', mode);
  $$('[data-calendar-mode]').forEach((button) => {
    const active = button.dataset.calendarMode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $('#month-view').classList.toggle('hidden', mode !== 'month');
  $('#week-view').classList.toggle('hidden', mode !== 'week');
  $('#tasks-view').classList.toggle('hidden', mode !== 'tasks');
  $('#previous-period').disabled = mode === 'tasks';
  $('#next-period').disabled = mode === 'tasks';
  runCalendarLoad();
}

async function loadHealth() {
  try {
    const health = await api('/api/system/health');
    $('#health-dot').className = `dot ${health.status === 'ok' ? 'ok' : 'error'}`;
    $('#health-text').textContent = health.status === 'ok' ? `Система работает · схема ${health.schemaVersion}` : 'Требуется проверка';
  } catch {
    $('#health-dot').className = 'dot error';
    $('#health-text').textContent = 'Сервер недоступен';
  }
}

function monthRange(date) {
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0);
  const start = new Date(first);
  start.setDate(first.getDate() - ((first.getDay() + 6) % 7));
  const end = new Date(last);
  end.setDate(last.getDate() + (6 - ((last.getDay() + 6) % 7)));
  return { start, end };
}

function weekRange(date) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { start, end };
}

function eventsForDate(items, dateKey) {
  return items.filter((item) => String(item.starts_at).slice(0, 10) === dateKey);
}

function calendarEventHtml(event, className = 'calendar-event') {
  const kind = event.item_kind === 'task' || event.source_kind === 'decision' ? 'task' : 'event';
  return `<button class="${className} ${escapeHtml(event.category)} ${escapeHtml(event.importance)} ${kind} ${event.status === 'completed' ? 'completed' : ''}" type="button" data-calendar-item="${escapeHtml(event.id)}" title="${escapeHtml(event.description || event.title)}">${escapeHtml(event.title)}</button>`;
}

function setCalendarTitle(mode, displayDate, range = null) {
  if (mode === 'tasks') {
    $('#calendar-title').textContent = 'Задачи';
    return;
  }
  if (mode === 'week' && range) {
    $('#calendar-title').textContent = `${dateLabel(localDateKey(range.start), { short: true })} — ${dateLabel(localDateKey(range.end), { short: true })}`;
    return;
  }
  $('#calendar-title').textContent = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' }).format(displayDate);
}

async function loadCalendar() {
  const sequence = ++state.calendarLoadSequence;
  const mode = state.calendarMode;
  const displayDate = new Date(state.calendarDate);
  if (mode === 'tasks') {
    setCalendarTitle(mode, displayDate);
    const { items } = await api('/api/tasks?limit=2000');
    if (sequence !== state.calendarLoadSequence) return;
    state.tasks = items;
    renderTasks();
  } else {
    const range = mode === 'week' ? weekRange(displayDate) : monthRange(displayDate);
    setCalendarTitle(mode, displayDate, range);
    const { items } = await api(`/api/calendar?from=${localDateKey(range.start)}&to=${localDateKey(range.end)}&limit=2000`);
    if (sequence !== state.calendarLoadSequence) return;
    state.calendarItems = items;
    if (mode === 'week') renderWeek(range);
    else renderMonth(range);
  }
  if (sequence === state.calendarLoadSequence) await loadCalendarContext();
}

function renderMonth(range) {
  $('#calendar-title').textContent = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' }).format(state.calendarDate);
  const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const today = localDateKey(new Date());
  const parts = weekdays.map((day) => `<div class="calendar-weekday">${day}</div>`);
  for (let current = new Date(range.start); current <= range.end; current.setDate(current.getDate() + 1)) {
    const day = new Date(current);
    const key = localDateKey(day);
    const events = eventsForDate(state.calendarItems, key);
    const classes = ['calendar-day'];
    if (day.getMonth() !== state.calendarDate.getMonth()) classes.push('outside');
    if (key === today) classes.push('today');
    parts.push(`<div class="${classes.join(' ')}" data-calendar-date="${key}">
      <div class="day-header"><span class="day-number">${day.getDate()}</span><button class="day-add" type="button" data-new-on-date="${key}" aria-label="Создать на ${escapeHtml(dateLabel(key))}">+</button></div>
      ${events.slice(0, 4).map((event) => calendarEventHtml(event)).join('')}
      ${events.length > 4 ? `<button type="button" class="text-button more-events" data-calendar-more="${key}" aria-label="Все записи за ${escapeHtml(dateLabel(key))}">Ещё ${events.length - 4}</button>` : ''}
    </div>`);
  }
  $('#month-view').innerHTML = `<div class="month-grid">${parts.join('')}</div>`;
}

function renderWeek(range) {
  const today = localDateKey(new Date());
  $('#calendar-title').textContent = `${dateLabel(localDateKey(range.start), { short: true })} — ${dateLabel(localDateKey(range.end), { short: true })}`;
  const columns = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const day = new Date(range.start);
    day.setDate(day.getDate() + offset);
    const key = localDateKey(day);
    const events = eventsForDate(state.calendarItems, key);
    columns.push(`<section class="week-day ${key === today ? 'today' : ''}" data-calendar-date="${key}">
      <header class="week-day-head"><strong>${day.getDate()}</strong><span>${escapeHtml(shortWeekday(day))}</span></header>
      <div class="week-events">
        ${events.length ? events.map((event) => `<button class="week-event" type="button" data-calendar-item="${escapeHtml(event.id)}"><strong>${escapeHtml(event.title)}</strong><span>${escapeHtml(timeLabel(event.starts_at))} · ${escapeHtml(categoryLabels[event.category] || event.category)}</span></button>`).join('') : '<div class="empty-state">Нет записей</div>'}
        <button class="quiet-button" type="button" data-new-on-date="${key}">+ Добавить</button>
      </div>
    </section>`);
  }
  $('#week-view').innerHTML = `<div class="week-grid">${columns.join('')}</div>`;
}

function taskGroup(title, items, className = '') {
  if (!items.length) return '';
  return `<section class="task-group ${className}"><div class="task-group-title"><strong>${escapeHtml(title)}</strong><span class="count-pill">${items.length}</span></div>${items.map((item) => `<article class="task-row ${item.status === 'completed' ? 'completed' : ''}">
    <button class="task-check" type="button" data-complete-task="${escapeHtml(item.id)}" aria-label="${item.status === 'completed' ? 'Вернуть задачу' : 'Отметить задачу выполненной'}">${item.status === 'completed' ? '✓' : ''}</button>
    <button class="text-button task-copy" type="button" data-calendar-item="${escapeHtml(item.id)}"><span class="task-title">${escapeHtml(item.title)}</span><span class="task-meta">${escapeHtml(categoryLabels[item.category] || item.category)}${item.description ? ` · ${escapeHtml(item.description)}` : ''}</span></button>
    <time class="task-date">${escapeHtml(dateLabel(item.starts_at, { short: true, year: false }))}</time>
  </article>`).join('')}</section>`;
}

function renderTasks() {
  const today = localDateKey(new Date());
  const open = state.tasks.filter((item) => item.status !== 'completed' && item.status !== 'cancelled');
  const overdue = open.filter((item) => String(item.starts_at).slice(0, 10) < today);
  const todayItems = open.filter((item) => String(item.starts_at).slice(0, 10) === today);
  const upcoming = open.filter((item) => String(item.starts_at).slice(0, 10) > today);
  const completed = state.tasks.filter((item) => item.status === 'completed').slice(-20).reverse();
  $('#tasks-view').innerHTML = [
    taskGroup('Просрочено', overdue, 'overdue'),
    taskGroup('Сегодня', todayItems),
    taskGroup('Предстоящие', upcoming),
    taskGroup('Выполнено', completed)
  ].filter(Boolean).join('') || '<div class="empty-state">Задач пока нет. Создайте первую задачу кнопкой «Создать».</div>';
}

function canReadReviews() {
  const session = window.kafedraAuthContext;
  return !session?.authEnabled || ['manager', 'admin'].includes(session.role);
}

async function openReviews() {
  if (!canReadReviews()) return { items: [] };
  return api('/api/review?status=open');
}

async function loadCalendarContext() {
  const today = new Date();
  const end = new Date(today);
  end.setDate(end.getDate() + 7);
  const [calendar, reviews] = await Promise.all([
    api(`/api/calendar?from=${localDateKey(today)}&to=${localDateKey(end)}&limit=100`),
    openReviews()
  ]);
  state.reviewItems = reviews.items;
  renderCalendarContext(calendar.items, reviews.items);
  updateReviewBadge(reviews.items.length);
}

function compactItems(items, emptyText) {
  return items.length ? items.map((item) => `<div class="compact-item"><div class="compact-time">${escapeHtml(timeLabel(item.starts_at))}</div><div><div class="compact-title">${escapeHtml(item.title)}</div><div class="compact-meta">${escapeHtml(categoryLabels[item.category] || item.category)}</div></div></div>`).join('') : `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
}

function renderCalendarContext(items, reviews) {
  const today = localDateKey(new Date());
  const todayItems = items.filter((item) => String(item.starts_at).slice(0, 10) === today);
  $('#today-date').textContent = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', weekday: 'long' }).format(new Date());
  $('#today-list').innerHTML = compactItems(todayItems, 'Сегодня ничего не запланировано.');
  $('#upcoming-list').innerHTML = compactItems(items.filter((item) => String(item.starts_at).slice(0, 10) > today).slice(0, 7), 'На ближайшие дни записей нет.');
  $('#upcoming-count').textContent = items.filter((item) => String(item.starts_at).slice(0, 10) > today).length;
  $('#calendar-attention').innerHTML = reviews.length ? reviews.slice(0, 3).map((item) => `<div class="compact-item"><div class="compact-time">Проверка</div><div><div class="compact-title">${escapeHtml(item.title)}</div><div class="compact-meta">${escapeHtml(item.proposed_action)}</div></div></div>`).join('') : '<div class="empty-state">Вопросов нет.</div>';
}

function openSheet(id) {
  $('#sheet-backdrop').classList.remove('hidden');
  $(id).classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeSheets(sheet = null) {
  const targets = sheet ? [sheet] : $$('.sheet');
  targets.forEach((element) => element.classList.add('hidden'));
  const stillOpen = $$('.sheet').some((element) => !element.classList.contains('hidden'));
  $('#sheet-backdrop').classList.toggle('hidden', !stillOpen);
  document.body.style.overflow = stillOpen ? 'hidden' : '';
}

function findCalendarItem(id) {
  return [...state.calendarItems, ...state.tasks].find((item) => item.id === id);
}

function openEventSheet(item = null, date = null) {
  $('#event-form').reset();
  $('#event-id').value = item?.id || '';
  $('#event-title').value = item?.title || '';
  $('#event-kind').value = item?.item_kind === 'task' || item?.source_kind === 'decision' ? 'task' : 'event';
  $('#event-date').value = String(item?.starts_at || date || localDateKey(new Date())).slice(0, 10);
  $('#event-category').value = item?.category || 'organizational';
  $('#event-importance').value = item?.importance || 'normal';
  $('#event-reminder').value = item?.reminder_minutes ?? '';
  $('#event-description').value = item?.description || '';
  $('#event-sheet-title').textContent = item ? (item.item_kind === 'task' ? 'Задача' : 'Событие') : 'Новая запись';
  openSheet('#event-sheet');
  requestAnimationFrame(() => $('#event-title').focus());
}

async function saveEvent(event) {
  event.preventDefault();
  const id = $('#event-id').value;
  const body = {
    title: $('#event-title').value.trim(),
    kind: $('#event-kind').value,
    startsAt: $('#event-date').value,
    category: $('#event-category').value,
    importance: $('#event-importance').value,
    reminderMinutes: $('#event-reminder').value === '' ? null : Number($('#event-reminder').value),
    description: $('#event-description').value.trim() || null,
    allDay: true
  };
  if (!body.title || !body.startsAt) return toast('Укажите название и дату.');
  if (id) await api(`/api/calendar/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  else await api('/api/calendar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  closeSheets($('#event-sheet'));
  if (id) window.dispatchEvent(new CustomEvent('kafedra:calendar-updated', { detail: { id } }));
  toast(id ? 'Изменения сохранены.' : body.kind === 'task' ? 'Задача добавлена.' : 'Событие добавлено.');
  await Promise.all([loadCalendar(), loadNotifications()]);
}

async function toggleTask(id) {
  const item = state.tasks.find(entry => entry.id === id);
  if (!item) return;
  await api(`/api/calendar/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: item.status === 'completed' ? 'open' : 'completed' })
  });
  window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
}

let documentRequest = 0;
let documentPoll;
async function loadDocuments() {
  clearTimeout(documentPoll);
  const sequence = ++documentRequest;
  const lifecycle = window.kafedraLifecycle;
  const path = lifecycle?.documentListUrl() || '/api/documents';
  const { items } = await api(path);
  if (sequence !== documentRequest || (lifecycle && path !== lifecycle.documentListUrl())) return;
  state.documents = items;
  renderDocuments();
  window.dispatchEvent(new CustomEvent('kafedra:documents-loaded', { detail: { items } }));
  if ($('[data-view-panel="documents"].active') && items.some(item =>
    item.lifecycle_status === 'active' && ['queued', 'extracting'].includes(item.processing_status))) {
    documentPoll = setTimeout(() => {
      if ($('[data-view-panel="documents"].active')) loadDocuments().catch(error => toast(error.message));
    }, 3000);
  }
}

function renderDocuments() {
  const target = $('#documents-table');
  const lifecycle = window.kafedraLifecycle;
  if (!state.documents.length) {
    target.innerHTML = `<div class="empty-state">${escapeHtml(lifecycle?.emptyDocuments() || 'Разбор начнётся автоматически.')}</div>`;
    return;
  }
  target.innerHTML = `<table><thead><tr><th>Документ</th><th>Тип</th><th>Состояние</th><th>Добавлен</th><th>Действия</th></tr></thead><tbody>${state.documents.map(item => {
    const canTemplate = item.lifecycle_status === 'active' && ['processed', 'needs_review'].includes(item.processing_status);
    return `<tr data-document-id="${escapeHtml(item.id)}">
      <td><button class="document-title document-open" type="button">${escapeHtml(item.title)}</button>
        <div class="list-meta">${escapeHtml(item.original_name)} · ${new Intl.NumberFormat('ru-RU').format(item.size_bytes)} байт</div>
        ${lifecycle?.documentBadge(item) || ''}
      </td>
      <td>${escapeHtml(lifecycle?.documentTypeLabel(item.document_type) || 'Документ')}</td>
      <td><span class="status ${escapeHtml(item.processing_status)}">${escapeHtml(statusLabels[item.processing_status] || 'Сохранён')}</span>
        ${item.extraction_error ? `<div class="list-meta">${escapeHtml(item.extraction_error)}</div>` : ''}
      </td>
      <td>${escapeHtml(dateLabel(item.created_at, { short: true }))}</td>
      <td><div class="row-actions">
        ${lifecycle?.controls('document', item, 'row') || ''}
        ${canTemplate ? `<button class="row-button" type="button" data-create-template="${escapeHtml(item.id)}">Создать шаблон</button>` : ''}
      </div></td>
    </tr>`;
  }).join('')}</tbody></table>`;
}

async function uploadFiles(files) {
  if (!files.length) return;
  const progress = $('#upload-progress');
  progress.classList.remove('hidden');
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    progress.textContent = `Загрузка ${index + 1} из ${files.length}: ${file.name}`;
    try {
      await api('/api/documents', {
        method: 'POST',
        headers: {
          'content-type': file.type || 'application/octet-stream',
          'x-file-name': encodeURIComponent(file.name),
          'idempotency-key': `${file.name}:${file.size}:${file.lastModified}`
        },
        body: file
      });
    } catch (error) {
      toast(`${file.name}: ${error.message}`);
    }
  }
  progress.textContent = 'Документы приняты. Можно продолжать работу — обработка идёт на сервере.';
  setTimeout(() => progress.classList.add('hidden'), 3500);
  await loadDocuments();
}

async function loadTemplates() {
  const { items } = await api('/api/templates');
  state.templates = items;
  renderTemplates();
}

function renderTemplates() {
  const target = $('#templates-grid');
  target.innerHTML = state.templates.length ? state.templates.map((item) => `<article class="template-card">
    <div class="template-card-head"><div><h3>${escapeHtml(item.name)}</h3><p>${escapeHtml(item.source_document_title || 'Исходный документ не указан')}</p></div><span class="status ${escapeHtml(item.status)}">${item.status === 'active' ? 'Активен' : escapeHtml(item.status)}</span></div>
    <div class="template-stats"><div class="template-stat"><strong>${item.fields?.length ?? item.field_count ?? 0}</strong><span>полей</span></div><div class="template-stat"><strong>${item.usage_count}</strong><span>применений</span></div><div class="template-stat"><strong>v${item.version}</strong><span>версия</span></div></div>
  </article>`).join('') : '<div class="empty-state">Шаблонов пока нет. Выберите обработанный документ и нажмите «Создать шаблон».</div>';
}

function fillTemplateDocumentSelect(documents, preferredId) {
  const select = $('#template-document-select');
  const ready = documents.filter((item) => item.lifecycle_status === 'active' && ['processed', 'needs_review'].includes(item.processing_status));
  select.innerHTML = ready.length ? ready.map((item) => `<option value="${escapeHtml(item.id)}" ${preferredId === item.id ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('') : '<option value="">Нет обработанных документов</option>';
}

function resetTemplateWizard(documents, documentId) {
  state.template = { step: 1, source: null, fields: [], selectedLine: null, preview: null };
  $('#template-name').value = '';
  $('#template-document-type').value = 'custom_document';
  $('#matcher-filename').value = '';
  $('#matcher-phrases').value = '';
  $('#template-preview-result').innerHTML = 'Сначала выполните проверку.';
  $('#template-preview-result').className = 'template-preview-result empty-state';
  $('#template-document-preview').innerHTML = 'Текст появится здесь. Оригинальный файл не изменяется.';
  $('#template-document-preview').className = 'document-preview empty-state';
  fillTemplateDocumentSelect(documents, documentId);
  renderTemplateFields();
  setWizardStep(1);
}

async function beginTemplateWizard(documentId = null) {
  const { items } = await api('/api/documents?lifecycle=active&limit=1000');
  if (documentId && !items.some(item => item.id === documentId)) {
    const selected = await api(`/api/documents/${encodeURIComponent(documentId)}`);
    if (selected.lifecycle_status !== 'active') return toast('Сначала восстановите документ.');
    items.unshift(selected);
  }
  window.dispatchEvent(new CustomEvent('kafedra:template-opened'));
  resetTemplateWizard(items, documentId);
  openSheet('#template-sheet');
  if (documentId) await loadTemplateSource(documentId);
}

async function loadTemplateSource(documentId = $('#template-document-select').value) {
  if (!documentId) return toast('Сначала добавьте и обработайте документ.');
  const source = await api(`/api/templates/source?documentId=${encodeURIComponent(documentId)}`);
  state.template.source = source;
  state.template.fields = [];
  state.template.selectedLine = null;
  $('#template-document-select').value = documentId;
  $('#template-name').value = `${source.title} · шаблон`;
  $('#template-document-title').textContent = source.title;
  $('#template-selection-hint').textContent = 'Щёлкните строку, которую нужно извлекать';
  renderDocumentPreview(source.lines);
  renderTemplateFields();
  setWizardStep(2);
}

function renderDocumentPreview(lines) {
  const target = $('#template-document-preview');
  target.className = 'document-preview';
  target.innerHTML = lines.map((line) => `<div class="document-line" data-line-number="${line.number}"><span class="line-number">${line.number}</span><span class="line-text">${escapeHtml(line.text || ' ')}</span></div>`).join('');
}

function suggestAnchor(text) {
  const source = String(text || '').trim();
  const colon = source.search(/[:：]/);
  if (colon > 0 && colon < 80) return source.slice(0, colon + 1).trim();
  const dash = source.search(/\s[—–-]\s/);
  if (dash > 0 && dash < 80) return source.slice(0, dash).trim();
  return source.split(/\s+/).slice(0, 5).join(' ');
}

function selectTemplateLine(number) {
  const line = state.template.source?.lines.find((item) => item.number === Number(number));
  if (!line) return;
  state.template.selectedLine = line;
  $$('.document-line').forEach((element) => element.classList.toggle('selected', Number(element.dataset.lineNumber) === line.number));
  $('#selected-line-card').textContent = line.text || 'Пустая строка';
  $('#field-editor').classList.remove('hidden');
  const anchor = suggestAnchor(line.text);
  $('#field-anchor').value = anchor;
  $('#field-label').value = anchor.replace(/[:：—–-]+$/, '').trim();
  $('#field-strategy').value = line.text.includes(':') ? 'after_label' : 'line';
  $('#field-type').value = /дат|срок/i.test(anchor) ? 'date' : 'string';
  $('#field-required').checked = true;
  $('#end-anchor-field').classList.add('hidden');
  requestAnimationFrame(() => $('#field-label').focus());
}

function slugKey(value, index) {
  const map = { а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'i',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'c',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya' };
  const translit = [...String(value || '').toLocaleLowerCase('ru-RU')].map((char) => map[char] ?? char).join('');
  const key = translit.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return key || `field_${index + 1}`;
}

function addTemplateField() {
  if (!state.template.selectedLine) return toast('Щёлкните строку документа.');
  const label = $('#field-label').value.trim();
  const anchor = $('#field-anchor').value.trim();
  if (!label || !anchor) return toast('Назовите поле и укажите подпись.');
  const strategy = $('#field-strategy').value;
  state.template.fields.push({
    key: slugKey(label, state.template.fields.length),
    label,
    type: $('#field-type').value,
    strategy,
    anchor,
    endAnchor: strategy === 'between' ? $('#field-end-anchor').value.trim() : null,
    required: $('#field-required').checked,
    sample: state.template.selectedLine.text
  });
  renderTemplateFields();
  $('#field-editor').classList.add('hidden');
  $('.document-line.selected')?.classList.remove('selected');
  state.template.selectedLine = null;
  toast(`Поле «${label}» добавлено.`);
}

function renderTemplateFields() {
  $('#field-count').textContent = state.template.fields.length;
  $('#template-fields').innerHTML = state.template.fields.map((field, index) => `<div class="template-field"><div><strong>${escapeHtml(field.label)}</strong><span>${escapeHtml(field.anchor)} · ${escapeHtml(field.strategy)} · ${escapeHtml(field.type)}</span></div><button class="remove-field" type="button" data-remove-field="${index}" aria-label="Удалить поле">×</button></div>`).join('');
}

export function clearTemplateFields() {
  state.template.fields = [];
  state.template.preview = null;
  renderTemplateFields();
}

export function setWizardStep(step) {
  state.template.step = Math.max(1, Math.min(3, Number(step)));
  $$('.wizard-step').forEach((button) => {
    const active = Number(button.dataset.wizardStep) === state.template.step;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
  });
  $$('.wizard-panel').forEach((panel, index) => panel.classList.toggle('active', index + 1 === state.template.step));
  $('#wizard-back').disabled = state.template.step === 1;
  $('#wizard-next').classList.toggle('hidden', state.template.step === 3);
  $('#save-template').classList.toggle('hidden', state.template.step !== 3);
  if (state.template.step === 3 && !$('#matcher-phrases').value.trim()) {
    $('#matcher-phrases').value = [...new Set(state.template.fields.map((field) => field.anchor).filter(Boolean))].slice(0, 4).join('\n');
  }
}

function currentTemplatePayload() {
  return {
    documentVersionId: state.template.source?.version_id,
    name: $('#template-name').value.trim(),
    documentType: $('#template-document-type').value.trim() || 'custom_document',
    matcher: {
      filenameContains: $('#matcher-filename').value.trim(),
      requiredPhrases: $('#matcher-phrases').value.split('\n').map((value) => value.trim()).filter(Boolean)
    },
    fields: state.template.fields
  };
}

async function previewCurrentTemplate() {
  if (!state.template.source) return toast('Выберите документ.');
  if (!state.template.fields.length) return toast('Добавьте хотя бы одно поле.');
  const preview = await api('/api/templates/preview', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(currentTemplatePayload())
  });
  state.template.preview = preview.result;
  renderTemplatePreview(preview.result);
  return preview.result;
}

function renderTemplatePreview(result) {
  const fieldMap = new Map(state.template.fields.map((field) => [field.key, field.label]));
  const values = Object.entries(result.values || {});
  const missing = result.missing || [];
  $('#template-preview-result').className = 'template-preview-result';
  $('#template-preview-result').innerHTML = `${values.map(([key, value]) => `<div class="preview-value"><strong>${escapeHtml(fieldMap.get(key) || key)}</strong><span>${escapeHtml(typeof value === 'boolean' ? (value ? 'Да' : 'Нет') : value)}</span></div>`).join('')}${missing.map((item) => `<div class="preview-value preview-missing"><strong>${escapeHtml(item.label)}</strong><span>Не найдено</span></div>`).join('')}<div class="list-meta">Уверенность: ${Math.round((result.confidence || 0) * 100)}%</div>`;
}

async function saveCurrentTemplate() {
  const payload = currentTemplatePayload();
  if (!payload.name) return toast('Назовите шаблон.');
  if (!payload.fields.length) return toast('Добавьте хотя бы одно поле.');
  if (!state.template.preview) await previewCurrentTemplate();
  await api('/api/templates', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  });
  window.dispatchEvent(new CustomEvent('kafedra:template-saved', { detail: { documentVersionId: payload.documentVersionId } }));
  closeSheets($('#template-sheet'));
  toast('Шаблон сохранён. Следующие похожие документы будут обработаны автоматически.');
  await Promise.all([loadTemplates(), loadDocuments(), loadReview()]);
}

let isReviewAiRunning = false;
let reviewLoad = 0;
const reviewDrafts = new Map();
const reviewStatus = message => {
  const status = $('#review-ai-global-status');
  if (status) status.textContent = message;
};

function renderReviewDraft(id) {
  const draft = reviewDrafts.get(id);
  const input = document.getElementById(`review-input-${id}`);
  if (!draft || !input) return;
  const card = input.closest('.review-card');
  if (input.value !== draft.value) input.value = draft.value;
  card.classList.toggle('review-card-ai-suggested', Boolean(draft.suggested && !draft.manual && input.value));
  const quote = document.getElementById(`review-quote-${id}`);
  quote.textContent = [draft.hint, draft.error].filter(Boolean).join(' · ');
  quote.classList.toggle('hidden', !quote.textContent);
  input.disabled = Boolean(draft.saving);
  card.querySelector('[data-ai-suggest-review]').disabled = Boolean(draft.pending || draft.saving);
  card.querySelector('[data-apply-review]').disabled = Boolean(draft.saving || !input.value.trim());
  card.querySelector('[data-resolve-review]').disabled = Boolean(draft.saving);
}

$('#review-list')?.addEventListener('input', event => {
  if (!event.target.matches('.review-edit-input')) return;
  const id = event.target.closest('.review-card').dataset.reviewId;
  Object.assign(reviewDrafts.get(id), { value: event.target.value, manual: true, suggested: false, error: '' });
  renderReviewDraft(id);
});

async function suggestReview(id) {
  const draft = reviewDrafts.get(id);
  if (!draft || draft.saving || draft.pending) return false;
  draft.pending = true;
  draft.error = '';
  renderReviewDraft(id);
  try {
    const data = await api('/api/assistant/review-repair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewItemId: id })
    });
    if (reviewDrafts.get(id) !== draft || draft.saving) return false;
    const value = String(data.extracted?.value || '').trim();
    if (!data.ok || !value) throw new Error('Подсказки нет. Укажите значение вручную.');
    const { confidence, sourceQuote } = data.extracted;
    const score = Number.isFinite(confidence) && confidence >= 0 && confidence <= 1
      ? ` (${Math.round(confidence * 100)}%)` : '';
    draft.hint = `Вариант ИИ: ${value}${score}${sourceQuote ? ` · «${sourceQuote}»` : ' · без цитаты'}`;
    if (!draft.manual) {
      draft.value = value;
      draft.suggested = Boolean(sourceQuote);
    }
    return true;
  } catch (error) {
    draft.error = error.message;
    return false;
  } finally {
    draft.pending = false;
    renderReviewDraft(id);
  }
}

async function scheduleBackgroundReviewSuggestions(items, force = false) {
  if (isReviewAiRunning) return;
  const candidates = items.filter(({ id }) => {
    const draft = reviewDrafts.get(id);
    return draft && !draft.manual && !draft.pending && !draft.saving && (force || (!draft.value && !draft.error));
  });
  if (!candidates.length) {
    if (force) reviewStatus('Нет полей для подбора. Ручной ввод сохранён.');
    return;
  }
  isReviewAiRunning = true;
  let suggested = 0;
  try {
    for (const { id } of candidates) {
      if (!reviewDrafts.has(id) || reviewDrafts.get(id).manual) continue;
      if (await suggestReview(id)) suggested++;
    }
    reviewStatus(`Подсказок — ${suggested} из ${candidates.length}. Проверьте значения перед применением. Без цитаты применяйте по одному.`);
  } finally {
    isReviewAiRunning = false;
  }
}

async function loadReview() {
  const load = ++reviewLoad;
  const { items } = await openReviews();
  if (load !== reviewLoad) return;
  const active = new Set(items.filter(item => item.repairField).map(item => item.id));
  for (const id of reviewDrafts.keys()) if (!active.has(id)) reviewDrafts.delete(id);
  for (const id of active) if (!reviewDrafts.has(id)) reviewDrafts.set(id, { value: '' });
  state.reviewItems = items;
  updateReviewBadge(items.length);
  const listEl = $('#review-list');
  if (!listEl) return;
  const actions = document.querySelector('.review-head-actions');
  if (actions) actions.classList.toggle('hidden', !canReadReviews());
  if (!canReadReviews()) {
    listEl.innerHTML = '<div class="empty-state">Проверка данных доступна руководителю и администратору.</div>';
    return;
  }
  // A directive has one editor for its date, people and classification.
  // A generic review acknowledgement would leave the actual assignment unchanged.
  const isPointField = item => item.source_kind === 'assignment' && item.directive_id &&
    /^(?:executor_missing|executor_unresolved|controller_unresolved:.*|due_date_missing)$/u.test(item.issue_code);
  const shown = new Set();
  listEl.innerHTML = items.length ? items.map((item) => {
    if (isPointField(item)) {
      if (shown.has(item.source_id)) return '';
      shown.add(item.source_id);
      return `<article class="review-card" data-review-document="${escapeHtml(item.document_id || '')}" tabindex="-1">
        <div class="review-card-main">
          <h3>Пункт распоряжения</h3>
          <p class="review-explanation">${escapeHtml(item.explanation)}</p>
          <p class="review-action">${items.filter(other => isPointField(other) && other.source_id === item.source_id).map(other => escapeHtml(other.title)).join(' · ')}</p>
        </div>
        <div class="review-card-actions">
          <button type="button" class="primary-button" data-review-directive="${escapeHtml(item.directive_id)}" data-point="${escapeHtml(item.source_id)}">Открыть пункт</button>
          <button type="button" class="secondary-button" data-review-directive="${escapeHtml(item.directive_id)}" data-point="${escapeHtml(item.source_id)}" data-analyze>Разобрать пункты с ИИ</button>
        </div>
      </article>`;
    }
    if (item.agendaHint) {
      const { meetingId, field } = item.agendaHint;
      return `<article class="review-card" data-review-document="${escapeHtml(item.document_id || '')}" data-review-id="${escapeHtml(item.id)}" tabindex="-1">
        <div class="review-card-main">
          <h3>${escapeHtml(item.title)}</h3>
          <p class="review-explanation"><a href="/api/documents/${encodeURIComponent(item.document_id)}/content?variant=original" target="_blank" rel="noopener">${escapeHtml(item.document_name || 'Открыть протокол')}</a></p>
          <p class="review-action">Сверьте формулировку с фрагментом протокола и сохраните в повестке.</p>
        </div>
        <div class="review-card-actions">
          <button type="button" class="primary-button" data-review-meeting="${escapeHtml(meetingId)}" data-hint-id="${escapeHtml(item.id)}">${field === 'title' ? 'Подобрать вопрос' : 'Подобрать решение'}</button>
          <button type="button" class="secondary-button" data-resolve-review="${escapeHtml(item.id)}">Закрыть без изменений</button>
        </div>
      </article>`;
    }
    const isOcr = item.document_id && item.issue_code?.startsWith('ocr_');
    if (isOcr || item.directive_id || item.issue_code?.startsWith('directive_')) {
      return `<article class="review-card" data-review-document="${escapeHtml(item.document_id || '')}" tabindex="-1">
        <div class="review-card-main">
          <h3>${escapeHtml(item.title)}</h3>
          <p class="review-explanation">${escapeHtml(item.explanation)}</p>
          <p class="review-action">${escapeHtml(item.proposed_action)}</p>
          ${item.document_id ? `<a href="/api/documents/${encodeURIComponent(item.document_id)}/content?variant=original" target="_blank" rel="noopener">${escapeHtml(item.document_name || 'Открыть исходник')}</a>` : ''}
        </div>
        <div class="review-card-actions">
          ${isOcr && item.source_excerpt ? `<button type="button" class="primary-button" data-correct-ocr="${escapeHtml(item.document_id)}">Проверить текст</button>` : ''}
          ${item.directive_id ? `<button type="button" class="primary-button" data-review-directive="${escapeHtml(item.directive_id)}">Открыть распоряжение</button>` : ''}
          <button class="secondary-button" type="button" data-resolve-review="${escapeHtml(item.id)}">Проверено</button>
        </div>
      </article>`;
    }
    return `<article class="review-card" data-review-document="${escapeHtml(item.document_id || '')}" tabindex="-1" id="review-card-${escapeHtml(item.id)}" data-review-id="${escapeHtml(item.id)}">
      <div class="review-card-main">
        <div class="review-title-row">
          <div class="review-title-group">
            <h3>${escapeHtml(item.title)}</h3>
            ${item.document_id && item.document_name ? `<span class="review-doc-badge">📄 <a href="/api/documents/${encodeURIComponent(item.document_id)}/content?variant=original" target="_blank" rel="noopener" class="review-doc-link" title="Открыть оригинальный файл">${escapeHtml(item.document_name)}</a></span>` : ''}
          </div>
          <span class="review-badge-tag ${item.severity === 'error' ? 'error' : 'warning'}">${item.severity === 'error' ? 'Требует решения' : 'Внимание'}</span>
        </div>
        <p class="review-explanation">${escapeHtml(item.explanation)}</p>
        <p class="review-action"><strong>Что сделать:</strong> ${escapeHtml(item.proposed_action)}</p>
        ${item.source_excerpt ? `
        <details class="review-doc-details">
          <summary class="review-details-toggle">Посмотреть фрагмент документа</summary>
          <pre class="review-doc-excerpt">${escapeHtml(item.source_excerpt)}</pre>
        </details>` : ''}
        ${item.repairField ? `<div class="review-edit-row">
          <input type="${item.repairField === 'meetingDate' ? 'date' : 'text'}" class="review-edit-input" id="review-input-${escapeHtml(item.id)}"
            aria-label="${item.repairField === 'meetingDate' ? 'Дата заседания' : 'Номер протокола'}" maxlength="100" placeholder="Номер протокола" />
          <button class="quiet-button review-ai-button" type="button" data-ai-suggest-review="${escapeHtml(item.id)}" title="Извлечь реквизит из текста документа с помощью нейросети">
            ✨ Подобрать через ИИ
          </button>
        </div>
        <div class="review-quote-box hidden" role="status" id="review-quote-${escapeHtml(item.id)}"></div>` : ''}
      </div>
      <div class="review-card-actions">
        ${item.repairField ? `<button class="primary-button" type="button" data-apply-review="${escapeHtml(item.id)}">Применить</button>` : ''}
        ${item.meeting_id ? `<button class="secondary-button" type="button" data-review-meeting="${escapeHtml(item.meeting_id)}">Открыть заседание</button>` : ''}
        <button class="secondary-button" type="button" data-resolve-review="${escapeHtml(item.id)}">Закрыть без изменений</button>
      </div>
    </article>`;
  }).join('') : '<div class="empty-state">Все текущие вопросы разобраны.</div>';

  for (const id of active) renderReviewDraft(id);
  window.dispatchEvent(new CustomEvent('kafedra:review-loaded'));
  const generic = active.size > 0;
  if (reviewAiAllBtn) reviewAiAllBtn.hidden = !generic;
  if (reviewAiApplyAllBtn) reviewAiApplyAllBtn.hidden = !generic;
  if (generic) {
    scheduleBackgroundReviewSuggestions(items);
  } else {
    const statusEl = $('#review-ai-global-status');
    if (statusEl) statusEl.textContent = '';
  }
}

function updateReviewBadge(count) {
  $('#review-badge').textContent = count;
  $('#review-badge').classList.toggle('hidden', count === 0);
}

let notificationRequest = 0;
let notificationProfile;
let notificationHtml;

function selectedPerson() {
  const auth = window.kafedraAuthContext;
  if (auth?.role === 'staff' && auth.user?.person?.id) return auth.user.person.id;
  return localStorage.getItem('kafedra-current-person-id') || '';
}

function showNotifications(data) {
  const badge = $('#notification-badge');
  badge.textContent = data.unread;
  badge.classList.toggle('hidden', data.unread === 0);
  const actor = window.kafedraAuthContext?.user?.person?.id;
  const own = !actor || !notificationProfile || actor === notificationProfile;
  const list = $('#notification-list');
  const focus = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  const html = data.items.map(item => {
    const key = escapeHtml(item.key);
    const task = item.sourceId && ['assignment', 'periodic_task'].includes(item.sourceKind);
    const link = task ? `<button type="button" class="text-button notification-open"
      data-notification-open="${key}" data-work-kind="${item.sourceKind}" data-work-id="${escapeHtml(item.sourceId)}">Открыть задачу</button>`
      : `<time>${escapeHtml(dateLabel(item.notifyAt, { short: true }))}</time>`;
    return `<article class="notification-item ${item.read ? 'read' : ''}">
      <span class="notification-dot"></span><div><strong>${escapeHtml(item.title)}</strong>
      <p>${escapeHtml(item.body)}</p>${link}</div>
      ${own ? `<div class="notification-actions">
        ${item.read ? '' : `<button type="button" data-notification-action="read" data-notification-key="${key}" aria-label="Прочитано" title="Прочитано">✓</button>`}
        <button type="button" data-notification-action="dismiss" data-notification-key="${key}" aria-label="Скрыть" title="Скрыть">×</button>
      </div>` : ''}
    </article>`;
  }).join('') || '<div class="empty-state">Новых уведомлений нет.</div>';
  if (notificationHtml === html) return;
  notificationHtml = html;
  list.innerHTML = html;
  if (focus) {
    const same = $$('button', list).find(button => focus.notificationOpen
      ? button.dataset.notificationOpen === focus.notificationOpen
      : button.dataset.notificationKey === focus.notificationKey && button.dataset.notificationAction === focus.notificationAction);
    (same || $('button', list) || $('#notification-button')).focus({ preventScroll: true });
  }
}

async function loadNotifications() {
  const sequence = ++notificationRequest;
  const person = selectedPerson();
  if (notificationProfile !== person) {
    notificationProfile = person;
    showNotifications({ items: [], unread: 0 });
  }
  const path = person ? '/api/personal-notifications?personId=' + encodeURIComponent(person) + '&' : '/api/notifications?';
  const data = await api(path + 'limit=100');
  if (sequence === notificationRequest && person === selectedPerson()) showNotifications(data);
}

window.addEventListener('kafedra-auth-changed', () => {
  notificationRequest++;
  notificationProfile = undefined;
  showNotifications({ items: [], unread: 0 });
});
window.addEventListener('kafedra:notification-profile-changed', () => loadNotifications().catch(error => toast(error.message)));
window.addEventListener('kafedra-profiles-changed', () => loadNotifications().catch(error => toast(error.message)));

async function changeNotification(button) {
  const personId = notificationProfile;
  if (personId !== selectedPerson()) return loadNotifications();
  button.disabled = true;
  try {
    const { notificationKey: key, notificationAction: action } = button.dataset;
    await api(personId ? '/api/personal-notifications/state' : '/api/notifications/state', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, action, personId })
    });
    await loadNotifications();
  } finally {
    button.disabled = false;
  }
}

async function performSearch(query) {
  const target = $('#search-results');
  target.innerHTML = '<div class="empty-state">Поиск…</div>';
  const { items } = await api(`/api/search?q=${encodeURIComponent(query)}`);
  target.innerHTML = items.length ? items.map((item) => `<article class="search-result"><h3>${escapeHtml(item.title)}</h3><p>${safeSnippet(item.snippet)}</p><div class="list-meta">Источник: ${escapeHtml(item.source_kind)}</div></article>`).join('') : '<div class="empty-state">Совпадений не найдено. Попробуйте другую формулировку.</div>';
}

function refreshWorkBadges() {
  Promise.allSettled([loadNotifications(), openReviews().then(({ items }) => updateReviewBadge(items.length))]);
}
window.addEventListener('kafedra:meeting-updated', refreshWorkBadges);
window.addEventListener('directive-point-changed', refreshWorkBadges);
window.addEventListener('kafedra:lifecycle-changed', refreshWorkBadges);

async function refreshShell() {
  const refreshing = [loadHealth(), loadNotifications()];
  if (!isReviewAiRunning && !$('#review-list')?.contains(document.activeElement)) refreshing.push(loadReview());
  await Promise.allSettled(refreshing);
}

$('#navigation').addEventListener('click', (event) => {
  const button = event.target.closest('[data-view]');
  if (button) setView(button.dataset.view);
});
$('.mobile-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-view]');
  if (button) setView(button.dataset.view);
});
$('#calendar-mode-switch').addEventListener('click', (event) => {
  const button = event.target.closest('[data-calendar-mode]');
  if (button) setCalendarMode(button.dataset.calendarMode);
});

const reviewAiAllBtn = $('#review-ai-all-btn');
if (reviewAiAllBtn) {
  reviewAiAllBtn.addEventListener('click', () => {
    scheduleBackgroundReviewSuggestions(state.reviewItems || [], true);
  });
}

const reviewAiApplyAllBtn = $('#review-ai-apply-all-btn');
async function saveReview(id, apply) {
  const draft = reviewDrafts.get(id);
  if (draft?.saving || (apply && !draft?.value.trim())) return false;
  if (draft) {
    draft.saving = true;
    renderReviewDraft(id);
  }
  try {
    await api(`/api/review/${encodeURIComponent(id)}/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(apply ? { action: 'applied', appliedValue: draft.value.trim() } : { action: 'acknowledged' })
    });
    reviewDrafts.delete(id);
    document.getElementById(`review-card-${id}`)?.remove();
    return true;
  } catch (error) {
    if (draft) {
      draft.saving = false;
      draft.error = error.message;
      renderReviewDraft(id);
    }
    toast(error.message);
    return false;
  }
}

async function refreshAfterReview(message) {
  const results = await Promise.allSettled([loadReview(), loadCalendarContext(), loadDocuments()]);
  if (results.some(result => result.status === 'rejected')) message += ' Обновите экран для сверки.';
  reviewStatus(message);
  toast(message);
}

reviewAiApplyAllBtn?.addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.review-card-ai-suggested')].map(card => card.dataset.reviewId);
  if (!ids.length) return reviewStatus('Нет подготовленных подсказок с цитатой.');
  reviewAiApplyAllBtn.disabled = true;
  let applied = 0;
  let failed = 0;
  try {
    for (const id of ids) {
      const draft = reviewDrafts.get(id);
      if (!draft?.suggested || draft.manual || draft.saving || draft.pending) continue;
      if (await saveReview(id, true)) applied++;
      else failed++;
    }
    await refreshAfterReview(`Применено — ${applied}. Ошибок — ${failed}.${failed ? ' Исправьте значения или повторите применение.' : ''}`);
  } finally {
    reviewAiApplyAllBtn.disabled = false;
  }
});

document.body.addEventListener('click', async (event) => {
  const openView = event.target.closest('[data-open-view]');
  if (openView) setView(openView.dataset.openView);
  const newOnDate = event.target.closest('[data-new-on-date]');
  if (newOnDate) openEventSheet(null, newOnDate.dataset.newOnDate);
  const calendarButton = event.target.closest('[data-calendar-item]');
  if (calendarButton) openEventSheet(findCalendarItem(calendarButton.dataset.calendarItem));
  const taskButton = event.target.closest('[data-complete-task]');
  if (taskButton && !taskButton.disabled) {
    taskButton.disabled = true;
    try { await toggleTask(taskButton.dataset.completeTask); }
    catch (error) { toast(error.message); }
    finally { taskButton.disabled = false; }
  }
  const more = event.target.closest('[data-calendar-more]');
  if (more) {
    state.calendarDate = new Date(`${more.dataset.calendarMore}T12:00:00`);
    setCalendarMode('week');
  }
  const createTemplateButton = event.target.closest('[data-create-template], [data-inspector-template]');
  if (createTemplateButton) {
    const { createTemplate, inspectorTemplate } = createTemplateButton.dataset;
    await beginTemplateWizard(createTemplate || inspectorTemplate).catch(error => toast(error.message));
  }
  const line = event.target.closest('[data-line-number]');
  if (line) selectTemplateLine(line.dataset.lineNumber);
  const removeField = event.target.closest('[data-remove-field]');
  if (removeField) {
    state.template.fields.splice(Number(removeField.dataset.removeField), 1);
    state.template.preview = null;
    renderTemplateFields();
  }
  const directive = event.target.closest('[data-review-directive]');
  if (directive) {
    if (!window.kafedraOpenDirectiveArchive) return toast('Распоряжения ещё загружаются. Повторите через несколько секунд.');
    return window.kafedraOpenDirectiveArchive(directive.dataset.reviewDirective, {
      pointId: directive.dataset.point, analyze: directive.hasAttribute('data-analyze')
    });
  }
  const meeting = event.target.closest('[data-review-meeting]');
  if (meeting) {
    if (!window.kafedraOpenMeeting) return toast('Заседания ещё загружаются. Повторите через несколько секунд.');
    return window.kafedraOpenMeeting(meeting.dataset.reviewMeeting, meeting.dataset.hintId);
  }
  const suggest = event.target.closest('[data-ai-suggest-review]');
  if (suggest) return suggestReview(suggest.dataset.aiSuggestReview);
  const resolve = event.target.closest('[data-resolve-review], [data-apply-review]');
  if (resolve) {
    const { applyReview, resolveReview } = resolve.dataset;
    resolve.disabled = true;
    if (await saveReview(applyReview || resolveReview, Boolean(applyReview))) {
      await refreshAfterReview(applyReview ? 'Значение сохранено.' : 'Проверка закрыта без изменений.');
    } else resolve.disabled = false;
    return;
  }
  const notificationAction = event.target.closest('[data-notification-action]');
  if (notificationAction) await changeNotification(notificationAction).catch(error => toast(error.message));
  if (event.target.closest('[data-notification-open]')) {
    $('#notification-popover').classList.add('hidden');
    $('#notification-button').setAttribute('aria-expanded', 'false');
  }
  if (event.target.closest('[data-close-sheet]')) closeSheets(event.target.closest('.sheet'));
  else if (event.target === $('#sheet-backdrop')) closeSheets();
});

$('#event-form').addEventListener('submit', saveEvent);
$('#file-input').addEventListener('change', (event) => uploadFiles([...event.target.files]));
$('#folder-sync-open-btn')?.addEventListener('click', async () => {
  const { openFolderSyncDialog } = await import('./folder-sync.js');
  openFolderSyncDialog({ onUpdated: () => loadDocuments() });
});
$('#create-button').addEventListener('click', () => openEventSheet());
$('#template-from-document').addEventListener('click', () => beginTemplateWizard().catch(error => toast(error.message)));
$('#template-load-document').addEventListener('click', () => loadTemplateSource());
$('#add-template-field').addEventListener('click', addTemplateField);
$('#field-strategy').addEventListener('change', () => $('#end-anchor-field').classList.toggle('hidden', $('#field-strategy').value !== 'between'));
$('#template-sheet .wizard-progress').addEventListener('click', (event) => {
  const step = Number(event.target.closest('[data-wizard-step]')?.dataset.wizardStep);
  if (![1, 2, 3].includes(step)) return;
  if (step > 1 && !state.template.source) return toast('Сначала откройте документ.');
  if (step === 3 && !state.template.fields.length) return toast('Добавьте хотя бы одно поле.');
  setWizardStep(step);
  if (step === 3) previewCurrentTemplate().catch((error) => toast(error.message));
});
$('#wizard-back').addEventListener('click', () => setWizardStep(state.template.step - 1));
$('#wizard-next').addEventListener('click', async () => {
  if (state.template.step === 1 && !state.template.source) return loadTemplateSource();
  if (state.template.step === 2 && !state.template.fields.length) return toast('Добавьте хотя бы одно поле.');
  setWizardStep(state.template.step + 1);
  if (state.template.step === 3) await previewCurrentTemplate();
});
$('#preview-template').addEventListener('click', previewCurrentTemplate);
$('#save-template').addEventListener('click', saveCurrentTemplate);
$('#previous-period').addEventListener('click', () => {
  if (state.calendarMode === 'month') state.calendarDate.setMonth(state.calendarDate.getMonth() - 1);
  else state.calendarDate.setDate(state.calendarDate.getDate() - 7);
  runCalendarLoad();
});
$('#next-period').addEventListener('click', () => {
  if (state.calendarMode === 'month') state.calendarDate.setMonth(state.calendarDate.getMonth() + 1);
  else state.calendarDate.setDate(state.calendarDate.getDate() + 7);
  runCalendarLoad();
});
$('#today-period').addEventListener('click', () => { state.calendarDate = new Date(); runCalendarLoad(); });
$('#notification-button').addEventListener('click', () => {
  const popover = $('#notification-popover');
  const opening = popover.classList.contains('hidden');
  popover.classList.toggle('hidden', !opening);
  $('#notification-button').setAttribute('aria-expanded', String(opening));
  if (opening) loadNotifications().catch(error => toast(error.message));
});
const assistantSheet = createAssistantSheet();
window.kafedraAssistant = assistantSheet;
$('#open-assistant')?.addEventListener('click', () => assistantSheet.open());
$('#open-search').addEventListener('click', () => setView('search'));
$('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = $('#search-input').value.trim();
  if (query) performSearch(query);
});
$('#collapse-sidebar').addEventListener('click', () => document.body.classList.add('sidebar-hidden'));
$('#show-sidebar').addEventListener('click', () => {
  if (window.matchMedia('(max-width: 720px)').matches) document.body.classList.toggle('mobile-sidebar-open');
  else document.body.classList.remove('sidebar-hidden');
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!$('.sheet:not(.hidden)')) {
      if (!$('#notification-popover').classList.contains('hidden')) {
        $('#notification-popover').classList.add('hidden');
        $('#notification-button').setAttribute('aria-expanded', 'false');
        $('#notification-button').focus();
      }
      if (state.currentView === 'search' && $('#search-input').value) $('#search-input').value = '';
    } else closeSheets();
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'k') {
    event.preventDefault();
    setView('search');
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'n') {
    event.preventDefault();
    openEventSheet();
  }
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('.popover-anchor')) {
    $('#notification-popover').classList.add('hidden');
    $('#notification-button').setAttribute('aria-expanded', 'false');
  }
});

// The server adds auth-next.js after this module. Wait for the session
// before requesting protected data, including on the first PIN screen.
window.addEventListener('DOMContentLoaded', async () => {
  const session = await window.kafedraAuthReady;
  if (!session || (session.authEnabled && !session.authenticated)) return;
  setCalendarMode(state.calendarMode, true);
  refreshShell();
  state.refreshTimer = setInterval(refreshShell, 30_000);
}, { once: true });

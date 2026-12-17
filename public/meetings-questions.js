import {
  meetingsState,
  $m,
  escMeeting,
  meetingDate,
  meetingShortDate,
  openSourceFragment,
  showMeetingNotice
} from './meetings-state.js';
import {
  loadCalendarData,
  loadCalendarMeetingDetail,
  loadExportTemplates,
  loadMeeting,
  loadMeetingQuestions
} from './meetings-data.js';

const COLUMNS_STORAGE_KEY = 'kafedra-meetings-export-columns-v1';
const TEMPLATE_STORAGE_KEY = 'kafedra-meetings-export-template-v1';

const MONTH_NAMES = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'
];
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

const EXPORT_COLUMNS = [
  { key: 'meeting_date', label: 'Дата заседания' },
  { key: 'protocol_number', label: 'Протокол №' },
  { key: 'item_no', label: '№ вопроса' },
  { key: 'title', label: 'Вопрос повестки' },
  { key: 'heard_text', label: 'Слушали' },
  { key: 'discussed_text', label: 'Обсудили' },
  { key: 'decision_text', label: 'Решили' },
  { key: 'responsible_raw', label: 'Ответственный' },
  { key: 'due_date', label: 'Срок' },
  { key: 'source_label', label: 'Источник' }
];

const DEFAULT_COLUMNS = EXPORT_COLUMNS.map((c) => c.key);

function loadSavedColumns() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(COLUMNS_STORAGE_KEY) || 'null');
    if (Array.isArray(raw) && raw.length) {
      const valid = new Set(EXPORT_COLUMNS.map((c) => c.key));
      const filtered = raw.filter((key) => valid.has(key));
      if (filtered.length) return filtered;
    }
  } catch {}
  return [...DEFAULT_COLUMNS];
}

function saveColumns(columns) {
  try { window.localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(columns)); } catch {}
}

function loadSavedTemplate() {
  try {
    return window.localStorage.getItem(TEMPLATE_STORAGE_KEY) || 'table_summary';
  } catch {
    return 'table_summary';
  }
}

function saveTemplate(templateId) {
  try { window.localStorage.setItem(TEMPLATE_STORAGE_KEY, String(templateId || 'table_summary')); } catch {}
}

function parseJsonSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

export function openAgendaItemFragment(item, meeting = null) {
  if (!item) return false;
  const evidence = item.evidence && typeof item.evidence === 'object'
    ? item.evidence
    : parseJsonSafe(item.evidence_json);
  const sources = Array.isArray(evidence.sources) ? evidence.sources : [];
  const lastSource = sources.length ? sources[sources.length - 1] : null;
  const documentId = item.source_document_id || meeting?.source_document_id || null;
  const documentVersionId = item.source_document_version_id
    || evidence.documentVersionId
    || lastSource?.documentVersionId
    || meeting?.source_document_version_id
    || null;
  const locator = evidence.locator || lastSource?.locator || (
    (evidence.page || evidence.paragraph || evidence.line || evidence.startLine || evidence.blockId)
      ? evidence
      : {}
  );
  const protocolNo = item.protocol_number || meeting?.protocol_number || null;
  const parentLabel = protocolNo ? `Протокол №${protocolNo}` : 'Заседание кафедры';
  const rawExcerpt = [item.title, item.heard_text, item.decision_text].filter(Boolean).join('\n').slice(0, 240);
  return openSourceFragment({
    documentId,
    documentVersionId,
    documentTitle: meeting?.source_original_name || meeting?.source_document_title || item.source_label || 'Протокол заседания',
    locator,
    segments: evidence.segments || locator?.segments || null,
    rawExcerpt,
    parentKind: 'meeting',
    parentId: item.meeting_id || meeting?.id || null,
    parentLabel,
    sourceKind: item.source_kind || (documentId ? 'agenda_item' : null),
    sourceId: item.source_id || item.agenda_item_id || item.id,
    title: item.title,
    meetingId: item.meeting_id || meeting?.id || null
  });
}

function isoDateKey(year, monthIndex, day) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function calendarGridCells(year, monthIndex) {
  const first = new Date(year, monthIndex, 1);
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const mondayOffset = (first.getDay() + 6) % 7;
  const prevMonthDays = new Date(year, monthIndex, 0).getDate();
  const cells = [];

  for (let i = mondayOffset - 1; i >= 0; i -= 1) {
    const d = prevMonthDays - i;
    const prevDate = new Date(year, monthIndex - 1, d);
    cells.push({
      dateKey: isoDateKey(prevDate.getFullYear(), prevDate.getMonth(), d),
      day: d,
      outside: true
    });
  }
  for (let d = 1; d <= daysInMonth; d += 1) {
    cells.push({
      dateKey: isoDateKey(year, monthIndex, d),
      day: d,
      outside: false
    });
  }
  let nextDay = 1;
  while (cells.length % 7 !== 0) {
    const nextDate = new Date(year, monthIndex + 1, nextDay);
    cells.push({
      dateKey: isoDateKey(nextDate.getFullYear(), nextDate.getMonth(), nextDay),
      day: nextDay,
      outside: true
    });
    nextDay += 1;
  }
  return cells;
}

function renderCalendarSideDetail() {
  const meeting = meetingsState.calendarSelectedMeeting;
  if (!meeting) {
    return `<aside class="meetings-calendar-detail" aria-label="Сведения о заседании">
      <div class="empty-state">Нажмите на заседание или срок решения в календаре, чтобы просмотреть повестку и перейти к нему.</div>
    </aside>`;
  }
  const agenda = meeting.agenda || [];
  return `<aside class="meetings-calendar-detail" aria-label="Выбранное заседание">
    <div class="calendar-detail-head">
      <div>
        <span class="meeting-kicker">${escMeeting(meetingDate(meeting.meeting_date))}</span>
        <h3>Протокол №${escMeeting(meeting.protocol_number || '—')}</h3>
        <p>${escMeeting(meeting.title || 'Заседание кафедры')}</p>
      </div>
    </div>
    <div class="calendar-detail-actions">
      <button type="button" class="primary-button" data-cal-open-meeting="${escMeeting(meeting.id)}">Открыть заседание</button>
      <button type="button" class="secondary-button" data-cal-export-meeting="${escMeeting(meeting.id)}">Выгрузить вопросы</button>
    </div>
    <div class="calendar-detail-agenda">
      <h4>Повестка · ${agenda.length}</h4>
      ${agenda.length ? `<ol>${agenda.map((item) => `
        <li>
          <button type="button" class="calendar-detail-question-btn" data-cal-open-meeting="${escMeeting(meeting.id)}" data-cal-question-id="${escMeeting(item.id)}">
            <strong>${Number(item.item_no)}. ${escMeeting(item.title)}</strong>
            ${item.decision_text ? `<small>${escMeeting(item.decision_text.slice(0, 110))}${item.decision_text.length > 110 ? '…' : ''}</small>` : '<small class="muted">Решение не заполнено</small>'}
          </button>
        </li>
      `).join('')}</ol>` : '<div class="empty-state">В повестке пока нет вопросов.</div>'}
    </div>
  </aside>`;
}

export function renderMeetingsCalendar() {
  const root = $m('#meetings-calendar-root');
  if (!root) return;
  const cursor = meetingsState.calendarCursor;
  const year = cursor.year;
  const month = cursor.month;
  const todayKey = new Date().toISOString().slice(0, 10);

  const meetingsByDate = new Map();
  for (const m of meetingsState.calendarMeetings || []) {
    if (!m.meeting_date) continue;
    const key = String(m.meeting_date).slice(0, 10);
    const list = meetingsByDate.get(key) || [];
    list.push(m);
    meetingsByDate.set(key, list);
  }

  const deadlinesByDate = new Map();
  for (const q of meetingsState.calendarQuestions || []) {
    if (!q.due_date) continue;
    const key = String(q.due_date).slice(0, 10);
    const list = deadlinesByDate.get(key) || [];
    list.push(q);
    deadlinesByDate.set(key, list);
  }

  const periodLabel = meetingsState.calendarMode === 'year'
    ? `${year} год`
    : `${MONTH_NAMES[month]} ${year}`;

  let gridHtml = '';
  if (meetingsState.calendarMode === 'year') {
    gridHtml = `<div class="meetings-year-grid">${MONTH_NAMES.map((monthName, mIdx) => {
      const cells = calendarGridCells(year, mIdx);
      let monthMeetingsCount = 0;
      const dayCells = cells.map((cell) => {
        const dayMeetings = !cell.outside ? (meetingsByDate.get(cell.dateKey) || []) : [];
        const dayDeadlines = !cell.outside ? (deadlinesByDate.get(cell.dateKey) || []) : [];
        monthMeetingsCount += dayMeetings.length;
        const firstMeeting = dayMeetings[0];
        const cls = [
          'year-mini-day',
          cell.outside ? 'outside' : '',
          cell.dateKey === todayKey ? 'today' : '',
          dayMeetings.length ? 'has-meeting' : '',
          !dayMeetings.length && dayDeadlines.length ? 'has-deadline' : ''
        ].filter(Boolean).join(' ');
        if (firstMeeting) {
          return `<button type="button" class="${cls}" data-cal-meeting="${escMeeting(firstMeeting.id)}" title="Протокол №${escMeeting(firstMeeting.protocol_number || '—')} · ${dayMeetings.length} зас.">${cell.day}</button>`;
        }
        return `<span class="${cls}">${cell.outside ? '' : cell.day}</span>`;
      }).join('');
      return `<section class="year-mini-month">
        <header>
          <button type="button" class="year-mini-title" data-cal-month="${mIdx}">${monthName}</button>
          <span class="year-mini-count">${monthMeetingsCount ? `${monthMeetingsCount} зас.` : '—'}</span>
        </header>
        <div class="year-mini-weekdays">${WEEKDAYS.map((wd) => `<span>${wd}</span>`).join('')}</div>
        <div class="year-mini-days">${dayCells}</div>
      </section>`;
    }).join('')}</div>`;
  } else {
    const cells = calendarGridCells(year, month);
    gridHtml = `<div class="meetings-month-grid-wrap">
      <div class="meetings-month-weekdays">${WEEKDAYS.map((wd) => `<div>${wd}</div>`).join('')}</div>
      <div class="meetings-month-grid">${cells.map((cell) => {
        const dayMeetings = meetingsByDate.get(cell.dateKey) || [];
        const dayDeadlines = deadlinesByDate.get(cell.dateKey) || [];
        const isToday = cell.dateKey === todayKey;
        return `<div class="meetings-cal-cell ${cell.outside ? 'outside' : ''} ${isToday ? 'today' : ''}">
          <div class="meetings-cal-day-num">${cell.day}</div>
          <div class="meetings-cal-events">
            ${dayMeetings.map((m) => `
              <button type="button" class="meetings-cal-badge meeting ${m.id === meetingsState.calendarSelectedMeetingId ? 'active' : ''}" data-cal-meeting="${escMeeting(m.id)}" title="${escMeeting(m.title)}">
                <span>Пр. №${escMeeting(m.protocol_number || '—')}</span>
                <small>${Number(m.agenda_count || 0)} вопр.</small>
              </button>
            `).join('')}
            ${dayDeadlines.slice(0, 2).map((q) => `
              <button type="button" class="meetings-cal-badge deadline" data-cal-meeting="${escMeeting(q.meeting_id)}" data-cal-question-id="${escMeeting(q.agenda_item_id)}" title="Срок решения: ${escMeeting(q.title)}">
                <span>Срок · Пр. №${escMeeting(q.protocol_number || '—')}</span>
                <small>${escMeeting(q.title.slice(0, 24))}${q.title.length > 24 ? '…' : ''}</small>
              </button>
            `).join('')}
            ${dayDeadlines.length > 2 ? `<small class="meetings-cal-more">+${dayDeadlines.length - 2} срок(а)</small>` : ''}
          </div>
        </div>`;
      }).join('')}</div>
    </div>`;
  }

  root.innerHTML = `
    <div class="meetings-calendar-toolbar">
      <div class="meetings-calendar-nav">
        <button type="button" class="icon-button" data-cal-nav="prev" aria-label="Предыдущий период">‹</button>
        <button type="button" class="secondary-button" data-cal-nav="today">Сегодня</button>
        <button type="button" class="icon-button" data-cal-nav="next" aria-label="Следующий период">›</button>
        <h3 class="meetings-calendar-title">${escMeeting(periodLabel)}</h3>
      </div>
      <div class="meetings-calendar-right">
        <div class="meetings-calendar-legend">
          <span><i class="cal-dot meeting"></i>Заседание</span>
          <span><i class="cal-dot deadline"></i>Срок решения</span>
        </div>
        <div class="segmented" role="group" aria-label="Масштаб календаря">
          <button type="button" class="segment ${meetingsState.calendarMode === 'month' ? 'active' : ''}" data-cal-mode="month">Месяц</button>
          <button type="button" class="segment ${meetingsState.calendarMode === 'year' ? 'active' : ''}" data-cal-mode="year">Год</button>
        </div>
      </div>
    </div>
    <div class="meetings-calendar-layout">
      <div class="meetings-calendar-main">${gridHtml}</div>
      ${renderCalendarSideDetail()}
    </div>
  `;
}

function questionStatusBadge(q) {
  if (q.has_review) return '<span class="q-status-badge review">Проверить</span>';
  if (q.decision_text) return '<span class="q-status-badge decided">Решено</span>';
  return '<span class="q-status-badge undecided">Без решения</span>';
}

function questionRowsHtml(questions) {
  return questions.map((q) => {
    const checked = meetingsState.selectedQuestions.has(q.agenda_item_id) ? 'checked' : '';
    const hasFragment = Boolean(q.source_document_id || q.source_kind);
    const snippets = [
      q.heard_text ? `<div class="q-snippet"><b>Слушали:</b> ${escMeeting(q.heard_text)}</div>` : '',
      q.discussed_text ? `<div class="q-snippet"><b>Обсудили:</b> ${escMeeting(q.discussed_text)}</div>` : ''
    ].filter(Boolean).join('');
    return `<tr data-question-row="${escMeeting(q.agenda_item_id)}">
      <td class="q-col-check" data-label="Выбор">
        <label class="q-checkbox-hit">
          <input type="checkbox" data-select-question="${escMeeting(q.agenda_item_id)}" aria-label="Выбрать вопрос ${Number(q.item_no)}: ${escMeeting(q.title)}" ${checked}>
        </label>
      </td>
      <td class="q-col-date" data-label="Дата / Протокол">
        <strong class="tabular-nums">${escMeeting(meetingShortDate(q.meeting_date))}</strong>
        <small>Протокол №${escMeeting(q.protocol_number || '—')}</small>
      </td>
      <td class="q-col-title" data-label="Вопрос повестки">
        <div class="q-title-line">
          <span class="q-item-no">№${Number(q.item_no)}</span>
          <strong>${escMeeting(q.title)}</strong>
        </div>
        ${q.source_label ? `<small class="q-source-label">Источник: ${escMeeting(q.source_label)}</small>` : ''}
        ${snippets}
      </td>
      <td class="q-col-decision" data-label="Решение / Срок">
        <div class="q-decision-text">${q.decision_text ? escMeeting(q.decision_text) : '<span class="muted">Решение не указано</span>'}</div>
        ${(q.responsible_raw || q.due_date) ? `<div class="q-decision-meta">
          ${q.responsible_raw ? `<span><b>Отв.:</b> ${escMeeting(q.responsible_raw)}</span>` : ''}
          ${q.due_date ? `<span class="tabular-nums"><b>Срок:</b> ${escMeeting(meetingShortDate(q.due_date))}</span>` : ''}
        </div>` : ''}
      </td>
      <td class="q-col-status" data-label="Статус">${questionStatusBadge(q)}</td>
      <td class="q-col-actions" data-label="Действия">
        <div class="q-row-actions">
          <button type="button" class="secondary-button" data-open-question-meeting="${escMeeting(q.meeting_id)}" data-question-id="${escMeeting(q.agenda_item_id)}">Открыть заседание</button>
          ${hasFragment ? `<button type="button" class="text-button" data-open-question-fragment="${escMeeting(q.agenda_item_id)}">В документе</button>` : ''}
        </div>
      </td>
    </tr>`;
  }).join('');
}

export function renderQuestionsTab() {
  const root = $m('#meetings-questions-root');
  if (!root) return;
  const f = meetingsState.questionsFilters;
  const questions = meetingsState.questions || [];
  const selectedCount = questions.filter((q) => meetingsState.selectedQuestions.has(q.agenda_item_id)).length;
  const years = meetingsState.questionYears || [];

  const yearOptions = ['<option value="all">Все годы</option>', ...years.map((y) =>
    `<option value="${y}" ${String(f.year) === String(y) ? 'selected' : ''}>${y}</option>`
  )].join('');

  const meetingChoices = new Map();
  for (const m of meetingsState.meetings || []) {
    meetingChoices.set(m.id, `Протокол №${m.protocol_number || '—'} · ${meetingShortDate(m.meeting_date)}`);
  }
  for (const q of questions) {
    if (!meetingChoices.has(q.meeting_id)) {
      meetingChoices.set(q.meeting_id, `Протокол №${q.protocol_number || '—'} · ${meetingShortDate(q.meeting_date)}`);
    }
  }
  const meetingOptions = ['<option value="">Все заседания</option>', ...[...meetingChoices.entries()].map(([id, label]) =>
    `<option value="${escMeeting(id)}" ${f.meetingId === id ? 'selected' : ''}>${escMeeting(label)}</option>`
  )].join('');

  const hasActiveFilter = Boolean(f.q?.trim() || f.year !== 'all' || f.decisionState !== 'all' || f.meetingId);
  const allChecked = questions.length > 0 && selectedCount === questions.length;

  let toolbar = $m('.questions-toolbar', root);
  if (!toolbar) {
    root.innerHTML = `
      <div class="questions-toolbar">
        <div class="questions-filters">
          <input id="questions-search-input" type="search" placeholder="Поиск по вопросу, решению, ответственному, протоколу…" aria-label="Поиск по всем вопросам" value="${escMeeting(f.q || '')}">
          <select id="questions-year-filter" aria-label="Год">${yearOptions}</select>
          <select id="questions-state-filter" aria-label="Состояние решения">
            <option value="all">Все вопросы</option>
            <option value="decided">С решением</option>
            <option value="undecided">Без решения</option>
            <option value="with_due_date">Со сроком контроля</option>
            <option value="needs_review">Требуют проверки</option>
          </select>
          <select id="questions-meeting-filter" aria-label="Заседание">${meetingOptions}</select>
          <button type="button" class="text-button ${hasActiveFilter ? '' : 'hidden'}" data-questions-reset>Сбросить</button>
        </div>
        <div id="questions-bulk-bar" class="questions-bulk-bar"></div>
      </div>
      <div id="questions-results-container"></div>
    `;
    toolbar = $m('.questions-toolbar', root);
  } else {
    const searchEl = $m('#questions-search-input', toolbar);
    if (searchEl && document.activeElement !== searchEl && searchEl.value !== (f.q || '')) {
      searchEl.value = f.q || '';
    }
    const yearEl = $m('#questions-year-filter', toolbar);
    if (yearEl) yearEl.innerHTML = yearOptions;
    const stateEl = $m('#questions-state-filter', toolbar);
    if (stateEl) stateEl.value = f.decisionState || 'all';
    const meetingEl = $m('#questions-meeting-filter', toolbar);
    if (meetingEl) meetingEl.innerHTML = meetingOptions;
    const resetEl = $m('[data-questions-reset]', toolbar);
    if (resetEl) resetEl.classList.toggle('hidden', !hasActiveFilter);
  }

  const bulkBar = $m('#questions-bulk-bar', root);
  if (bulkBar) {
    bulkBar.innerHTML = `
      <div class="questions-selection-info">
        <span class="tabular-nums">Найдено: <strong>${questions.length}</strong>${selectedCount ? ` · Выбрано: <strong>${selectedCount}</strong>` : ''}</span>
        ${questions.length ? `<button type="button" class="text-button" data-questions-select-all>${allChecked ? 'Снять выбор' : 'Выбрать все'}</button>` : ''}
        ${selectedCount ? '<button type="button" class="text-button" data-questions-clear-selection>Снять выбор</button>' : ''}
      </div>
      <button type="button" class="primary-button" data-open-questions-export ${questions.length ? '' : 'disabled'}>
        Выгрузить (${selectedCount || questions.length})
      </button>
    `;
  }

  const resultsContainer = $m('#questions-results-container', root);
  if (resultsContainer) {
    resultsContainer.innerHTML = questions.length ? `
      <div class="questions-table-wrap">
        <table class="questions-table">
          <thead>
            <tr>
              <th class="q-col-check"><label class="q-checkbox-hit"><input type="checkbox" id="questions-toggle-all" aria-label="Выбрать все видимые вопросы" ${allChecked ? 'checked' : ''}></label></th>
              <th>Дата / Протокол</th>
              <th>Вопрос повестки</th>
              <th>Решение / Срок</th>
              <th>Статус</th>
              <th>Действия</th>
            </tr>
          </thead>
          <tbody>${questionRowsHtml(questions)}</tbody>
        </table>
      </div>
    ` : `<div class="empty-state">${meetingsState.questionsLoading ? 'Загрузка вопросов…' : hasActiveFilter ? 'По заданным фильтрам вопросы не найдены.' : 'Вопросы повестки пока отсутствуют.'}</div>`;
  }
}

export async function switchMeetingsTab(tab) {
  if (!['meetings', 'calendar', 'questions'].includes(tab)) return;
  meetingsState.activeTab = tab;
  document.querySelectorAll('[data-meetings-tab]').forEach((btn) => {
    const active = btn.dataset.meetingsTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-meetings-tabpanel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.meetingsTabpanel !== tab);
  });

  if (tab === 'calendar') {
    await loadCalendarData();
    renderMeetingsCalendar();
  } else if (tab === 'questions') {
    await loadMeetingQuestions();
    renderQuestionsTab();
  }
}

export async function navigateToMeetingQuestion(meetingId, questionId = null) {
  meetingsState.highlightQuestionId = questionId || null;
  await switchMeetingsTab('meetings');
  await loadMeeting(meetingId, false);
}

function parseFilenameFromDisposition(headerValue, fallback) {
  const header = String(headerValue || '');
  const utfMatch = header.match(/filename\*=UTF-8''([^;]+)/iu);
  if (utfMatch) {
    try { return decodeURIComponent(utfMatch[1]); } catch {}
  }
  const asciiMatch = header.match(/filename="([^"]+)"/iu);
  if (asciiMatch) return asciiMatch[1];
  return fallback;
}

export async function openQuestionsExportDialog(options = {}) {
  const scopedMeetingId = options.meetingId || null;
  if (!meetingsState.exportTemplates.length) {
    try { await loadExportTemplates(); } catch {}
  }
  if (!scopedMeetingId && meetingsState.activeTab !== 'questions' && !meetingsState.questions.length) {
    try { await loadMeetingQuestions(); } catch {}
  }

  let dialog = $m('#meetings-export-dialog');
  if (dialog) dialog.remove();

  const previousFocus = document.activeElement;
  dialog = document.createElement('dialog');
  dialog.id = 'meetings-export-dialog';
  dialog.className = 'meetings-export-dialog';
  dialog.setAttribute('aria-labelledby', 'meetings-export-dialog-title');

  const templates = meetingsState.exportTemplates.length
    ? meetingsState.exportTemplates
    : [
        { id: 'table_summary', kind: 'builtin', name: 'Сводная таблица вопросов' },
        { id: 'decisions_register', kind: 'builtin', name: 'Реестр решений и сроков контроля' },
        { id: 'protocol_digest', kind: 'builtin', name: 'Сборник повесток по заседаниям' }
      ];
  const builtinTemplates = templates.filter((t) => t.kind !== 'custom');
  const customTemplates = templates.filter((t) => t.kind === 'custom');
  const savedTemplate = loadSavedTemplate();
  const savedColumns = new Set(loadSavedColumns());

  const totalCount = scopedMeetingId
    ? Number(options.count ?? (meetingsState.calendarSelectedMeeting?.agenda?.length || meetingsState.meeting?.agenda?.length || 0))
    : Number(meetingsState.questions.length || meetingsState.questionsTotal || 0);
  const selectedIds = !scopedMeetingId
    ? [...meetingsState.selectedQuestions].filter((id) => meetingsState.questions.some((q) => q.agenda_item_id === id))
    : [];
  const defaultUseSelected = selectedIds.length > 0;
  const effectiveCount = defaultUseSelected ? selectedIds.length : totalCount;

  const templateOptionsHtml = `
    <optgroup label="Встроенные шаблоны">
      ${builtinTemplates.map((t) => `<option value="${escMeeting(t.id)}" ${savedTemplate === t.id ? 'selected' : ''}>${escMeeting(t.name)}</option>`).join('')}
    </optgroup>
    ${customTemplates.length ? `<optgroup label="Загруженные DOCX-шаблоны">
      ${customTemplates.map((t) => `<option value="${escMeeting(t.id)}" ${savedTemplate === t.id ? 'selected' : ''}>${escMeeting(t.name)}</option>`).join('')}
    </optgroup>` : ''}
  `;

  dialog.innerHTML = `
    <div class="export-dialog-head">
      <div>
        <span>Быстрая выгрузка</span>
        <h3 id="meetings-export-dialog-title">Выгрузка вопросов заседаний</h3>
      </div>
      <button type="button" class="icon-button" data-close-export-dialog aria-label="Закрыть окно">×</button>
    </div>
    <form class="export-dialog-body" novalidate>
      <div class="export-scope-banner">
        <strong data-export-scope-summary>Будет выгружено: ${effectiveCount} вопросов</strong>
        <span>${scopedMeetingId ? escMeeting(options.scopeLabel || 'Вопросы выбранного заседания') : (selectedIds.length ? 'Отмеченные вопросы из текущего списка' : 'Все вопросы по текущим фильтрам')}</span>
      </div>
      ${selectedIds.length ? `
        <div class="export-scope-choice">
          <label><input type="radio" name="exportScope" value="selected" checked> Только отмеченные (${selectedIds.length})</label>
          <label><input type="radio" name="exportScope" value="filtered"> Все по фильтру (${totalCount})</label>
        </div>
      ` : ''}
      <div class="export-primary-formats">
        <button type="button" class="primary-button export-format-btn" data-export-format="xlsx">Таблица Excel (.xlsx)</button>
        <button type="button" class="primary-button export-format-btn" data-export-format="docx">Документ Word (.docx)</button>
        <button type="button" class="secondary-button export-format-btn" data-export-format="csv">Таблица CSV</button>
      </div>
      <div class="export-options-grid">
        <label class="field">
          <span>Шаблон документа (для DOCX)</span>
          <select id="export-template-select" name="templateId">${templateOptionsHtml}</select>
        </label>
        <label class="field">
          <span>Заголовок выгрузки</span>
          <input id="export-title-input" name="title" type="text" value="${escMeeting(options.title || 'Вопросы заседаний кафедры')}">
        </label>
      </div>
      <fieldset class="export-columns-fieldset">
        <legend>Колонки таблицы</legend>
        <div class="export-columns-grid">
          ${EXPORT_COLUMNS.map((col) => `
            <label class="export-col-check">
              <input type="checkbox" name="columns" value="${escMeeting(col.key)}" ${savedColumns.has(col.key) ? 'checked' : ''}>
              <span>${escMeeting(col.label)}</span>
            </label>
          `).join('')}
        </div>
      </fieldset>
      <div class="export-dialog-status" role="status" aria-live="polite"></div>
      <div class="export-dialog-footer">
        <button type="button" class="secondary-button" data-close-export-dialog>Закрыть</button>
      </div>
    </form>
  `;

  document.body.append(dialog);
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus();
  });

  const statusEl = dialog.querySelector('.export-dialog-status');
  const summaryEl = dialog.querySelector('[data-export-scope-summary]');
  const templateSelect = dialog.querySelector('#export-template-select');
  const titleInput = dialog.querySelector('#export-title-input');

  dialog.addEventListener('change', (event) => {
    if (event.target.name === 'exportScope') {
      const count = event.target.value === 'selected' ? selectedIds.length : totalCount;
      summaryEl.textContent = `Будет выгружено: ${count} вопросов`;
    }
    if (event.target.name === 'columns') {
      const cols = [...dialog.querySelectorAll('input[name="columns"]:checked')].map((el) => el.value);
      if (cols.length) saveColumns(cols);
    }
    if (event.target === templateSelect) {
      saveTemplate(templateSelect.value);
    }
  });

  dialog.addEventListener('click', async (event) => {
    if (event.target.closest('[data-close-export-dialog]') || event.target === dialog) {
      dialog.close();
      return;
    }
    const formatBtn = event.target.closest('[data-export-format]');
    if (!formatBtn || formatBtn.disabled) return;

    const format = formatBtn.dataset.exportFormat;
    const cols = [...dialog.querySelectorAll('input[name="columns"]:checked')].map((el) => el.value);
    if (!cols.length) {
      statusEl.className = 'export-dialog-status error';
      statusEl.textContent = 'Отметьте хотя бы одну колонку для выгрузки.';
      return;
    }
    saveColumns(cols);
    saveTemplate(templateSelect.value);

    const scopeVal = dialog.querySelector('input[name="exportScope"]:checked')?.value;
    const useSelected = Boolean(selectedIds.length && scopeVal === 'selected');
    const filters = scopedMeetingId
      ? { meetingId: scopedMeetingId, year: 'all' }
      : { ...meetingsState.questionsFilters };

    const allBtns = [...dialog.querySelectorAll('[data-export-format]')];
    allBtns.forEach((b) => { b.disabled = true; });
    statusEl.className = 'export-dialog-status';
    statusEl.textContent = 'Формируем файл…';

    try {
      const response = await window.fetch('/api/meetings/questions/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          format,
          templateId: templateSelect.value,
          columns: cols,
          filters,
          questionIds: useSelected ? selectedIds : null,
          title: titleInput.value.trim()
        })
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData?.error?.message || `Ошибка выгрузки HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const fileName = parseFilenameFromDisposition(
        response.headers.get('content-disposition'),
        `voprosy-zasedaniy.${format}`
      );
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      statusEl.className = 'export-dialog-status success';
      statusEl.textContent = `Файл «${fileName}» сформирован и скачан.`;
      showMeetingNotice(`Выгружено в ${format.toUpperCase()}: ${fileName}`);
    } catch (error) {
      statusEl.className = 'export-dialog-status error';
      statusEl.textContent = error.message || 'Не удалось выполнить выгрузку.';
    } finally {
      allBtns.forEach((b) => { b.disabled = false; });
    }
  });

  dialog.showModal();
  dialog.querySelector('[data-export-format="xlsx"]')?.focus();
}

export async function handleCalendarAction(actionEl) {
  if (actionEl.dataset.calMode) {
    meetingsState.calendarMode = actionEl.dataset.calMode;
    renderMeetingsCalendar();
    return;
  }
  if (actionEl.dataset.calMonth !== undefined) {
    meetingsState.calendarCursor.month = Number(actionEl.dataset.calMonth);
    meetingsState.calendarMode = 'month';
    renderMeetingsCalendar();
    return;
  }
  if (actionEl.dataset.calNav) {
    const nav = actionEl.dataset.calNav;
    const c = meetingsState.calendarCursor;
    const prevYear = c.year;
    if (nav === 'today') {
      const today = new Date();
      c.year = today.getFullYear();
      c.month = today.getMonth();
    } else if (meetingsState.calendarMode === 'year') {
      c.year += nav === 'next' ? 1 : -1;
    } else {
      const d = new Date(c.year, c.month + (nav === 'next' ? 1 : -1), 1);
      c.year = d.getFullYear();
      c.month = d.getMonth();
    }
    if (c.year !== prevYear) await loadCalendarData();
    renderMeetingsCalendar();
    return;
  }
  if (actionEl.dataset.calOpenMeeting) {
    await navigateToMeetingQuestion(
      actionEl.dataset.calOpenMeeting,
      actionEl.dataset.calQuestionId || null
    );
    return;
  }
  if (actionEl.dataset.calExportMeeting) {
    const meeting = meetingsState.calendarSelectedMeeting;
    await openQuestionsExportDialog({
      meetingId: actionEl.dataset.calExportMeeting,
      count: (meeting?.agenda || []).length,
      scopeLabel: meeting ? `Протокол №${meeting.protocol_number || '—'} от ${meetingDate(meeting.meeting_date)}` : 'Выбранное заседание',
      title: meeting ? `Вопросы заседания · Протокол №${meeting.protocol_number || '—'}` : 'Вопросы заседания'
    });
    return;
  }
  if (actionEl.dataset.calMeeting) {
    await loadCalendarMeetingDetail(actionEl.dataset.calMeeting);
    if (actionEl.dataset.calQuestionId) {
      await navigateToMeetingQuestion(actionEl.dataset.calMeeting, actionEl.dataset.calQuestionId);
      return;
    }
    renderMeetingsCalendar();
  }
}

export async function handleQuestionsReload() {
  await loadMeetingQuestions();
  renderQuestionsTab();
}

export function openQuestionFragmentById(questionId) {
  const question = (meetingsState.questions || []).find((q) => q.agenda_item_id === questionId);
  if (!question) return false;
  return openAgendaItemFragment(question, null);
}

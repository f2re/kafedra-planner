function initialMeetingYear() {
  const current = new Date().getFullYear();
  try {
    const saved = Number(window.localStorage.getItem('kafedra-meetings-year'));
    return Number.isInteger(saved) && saved >= 2000 && saved <= 2100 ? saved : current;
  } catch {
    return current;
  }
}

function initialAllYears() {
  try {
    return window.localStorage.getItem('kafedra-meetings-all-years') === '1';
  } catch {
    return false;
  }
}

const nowDate = new Date();

export const meetingsState = {
  active: false,
  activeTab: 'meetings',
  settings: null,
  resources: { users: [], templates: [] },
  meetings: [],
  selectedMeetingId: null,
  meeting: null,
  sources: [],
  selectedForExtract: new Set(),
  selectedYear: initialMeetingYear(),
  allYears: initialAllYears(),
  meetingQuery: '',
  meetingStatusFilter: 'all',
  highlightQuestionId: null,
  calendarMode: 'month',
  calendarCursor: { year: initialMeetingYear(), month: nowDate.getMonth() },
  calendarMeetings: [],
  calendarQuestions: [],
  calendarSelectedMeetingId: null,
  calendarSelectedMeeting: null,
  calendarLoading: false,
  questions: [],
  questionsTotal: 0,
  questionYears: [],
  exportTemplates: [],
  questionsFilters: { year: 'all', q: '', decisionState: 'all', meetingId: '' },
  questionsLoading: false,
  selectedQuestions: new Set(),
  protocolImports: { year: initialMeetingYear(), items: [], summary: { total: 0, ready: 0, needs_review: 0, failed: 0, processing: 0 } },
  localProtocolUploads: []
};

export function selectMeetingYear(date) {
  const year = Number(String(date || '').slice(0, 4));
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return;
  if (meetingsState.selectedYear !== year) meetingsState.localProtocolUploads = [];
  meetingsState.selectedYear = year;
  const input = document.querySelector('#meeting-year-filter');
  if (input) input.value = String(year);
  try { window.localStorage.setItem('kafedra-meetings-year', String(year)); } catch {}
}

export const $m = (selector, root = document) => root.querySelector(selector);
export const $$m = (selector, root = document) => [...root.querySelectorAll(selector)];

export function escMeeting(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

export async function meetingApi(path, options = {}) {
  const response = await window.fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
    error.code = data?.error?.code || null;
    throw error;
  }
  return data;
}

export function meetingDate(value) {
  if (!value) return 'Дата не указана';
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

export function meetingShortDate(value) {
  const text = String(value || '').trim();
  const match = text.match(/^(20\d{2})-(\d{2})-(\d{2})/u);
  if (!match) return text || '—';
  return `${match[3]}.${match[2]}.${match[1]}`;
}

export function openSourceFragment(payload = {}) {
  if (payload.documentId && typeof window.kafedraSourceLinks?.openFragment === 'function') {
    return window.kafedraSourceLinks.openFragment(payload, {
      title: payload.title || payload.documentTitle || 'Фрагмент вопроса',
      parentLabel: payload.parentLabel || 'Заседание кафедры'
    });
  }
  if (payload.documentId && typeof window.kafedraOpenDocument === 'function') {
    return window.kafedraOpenDocument(payload.documentId);
  }
  if (payload.documentId) {
    window.open(`/api/documents/${encodeURIComponent(payload.documentId)}/content?variant=original`, '_blank', 'noopener');
    return true;
  }
  if (payload.sourceKind === 'plan_item' && payload.sourceId && typeof window.kafedraOpenPlan === 'function') {
    return window.kafedraOpenPlan(payload.sourceId);
  }
  showMeetingNotice('Исходный документ для этого вопроса не привязан.');
  return false;
}

function ensureMeetingStyles() {
  for (const [id, href] of [
    ['meetings-next-styles', '/meetings-next.css'],
    ['protocol-import-styles', '/protocol-import.css']
  ]) {
    if ($m(`#${id}`)) continue;
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = href;
    document.head.append(link);
  }
}

let templateEditorLoading = null;
function ensureMeetingTemplateEditor() {
  if (templateEditorLoading) return templateEditorLoading;
  templateEditorLoading = import('/meeting-template-editor.js')
    .then((module) => module.installMeetingTemplateEditorEnhancer())
    .catch(() => null);
  return templateEditorLoading;
}

let templateLibraryLoading = null;
function ensureMeetingTemplateLibrary() {
  if (templateLibraryLoading) return templateLibraryLoading;
  templateLibraryLoading = import('/meeting-template-library.js')
    .then((module) => module.installMeetingTemplateLibraryEnhancer())
    .catch(() => null);
  return templateLibraryLoading;
}

export function ensureMeetingsUi() {
  ensureMeetingStyles();
  ensureMeetingTemplateEditor();
  ensureMeetingTemplateLibrary();
  const nav = $m('#navigation');
  if (nav && !$m('[data-view="meetings"]', nav)) {
    const button = document.createElement('button');
    button.className = 'nav-item';
    button.dataset.view = 'meetings';
    button.innerHTML = '<span class="nav-icon" aria-hidden="true">◫</span><span>Заседания</span>';
    nav.querySelector('[data-view="documents"]')?.before(button);
  }
  const mobile = $m('.mobile-tabs');
  if (mobile && !$m('[data-view="meetings"]', mobile)) {
    const button = document.createElement('button');
    button.className = 'mobile-tab meeting-mobile-tab';
    button.dataset.view = 'meetings';
    button.innerHTML = '<span>◫</span>Заседания';
    mobile.querySelector('[data-view="documents"]')?.before(button);
  }
  const workspace = $m('.workspace');
  if (workspace && !$m('[data-view-panel="meetings"]')) {
    workspace.insertAdjacentHTML('beforeend', `
      <section class="view meetings-view" data-view-panel="meetings">
        <div class="meetings-heading">
          <div>
            <h2>Заседания кафедры</h2>
            <p>Загрузите протоколы за выбранный год, отслеживайте график и находите любой вопрос повестки.</p>
          </div>
          <div class="meetings-heading-actions">
            <label class="meeting-year-field"><span>Год</span><input id="meeting-year-filter" type="number" min="2000" max="2100" step="1" value="${meetingsState.selectedYear}"></label>
            <button id="meeting-all-years-toggle" class="secondary-button ${meetingsState.allYears ? 'active' : ''}" type="button" aria-pressed="${meetingsState.allYears ? 'true' : 'false'}">Все годы</button>
            <button id="meetings-export-open-button" class="secondary-button" type="button">Выгрузить вопросы</button>
            <label class="primary-button meeting-upload-button">Загрузить протоколы<input id="protocol-import-input" type="file" accept=".docx,.odt,.pdf,.txt" multiple hidden></label>
            <button id="meeting-create-button" class="secondary-button" type="button">Новое заседание</button>
            <button id="meeting-settings-button" class="secondary-button" type="button">Настройки</button>
          </div>
        </div>
        <div class="meetings-subtabs-bar">
          <div class="segmented meetings-subtabs" role="tablist" aria-label="Режимы раздела Заседания">
            <button type="button" class="segment ${meetingsState.activeTab === 'meetings' ? 'active' : ''}" role="tab" aria-selected="${meetingsState.activeTab === 'meetings' ? 'true' : 'false'}" data-meetings-tab="meetings">Заседания</button>
            <button type="button" class="segment ${meetingsState.activeTab === 'calendar' ? 'active' : ''}" role="tab" aria-selected="${meetingsState.activeTab === 'calendar' ? 'true' : 'false'}" data-meetings-tab="calendar">Календарь</button>
            <button type="button" class="segment ${meetingsState.activeTab === 'questions' ? 'active' : ''}" role="tab" aria-selected="${meetingsState.activeTab === 'questions' ? 'true' : 'false'}" data-meetings-tab="questions">Все вопросы <span id="meetings-questions-tab-count" class="meetings-tab-count hidden">0</span></button>
          </div>
        </div>
        <div class="meetings-subpanel ${meetingsState.activeTab === 'meetings' ? '' : 'hidden'}" data-meetings-tabpanel="meetings" role="tabpanel">
          <div id="protocol-import-summary" class="protocol-import-summary"></div>
          <div id="meeting-settings-summary" class="meeting-settings-summary"></div>
          <div class="meetings-layout">
            <section class="meetings-list-panel" aria-label="Заседания">
              <div class="meetings-list-filters">
                <input id="meeting-search-input" type="search" placeholder="Поиск по номеру, теме, повестке…" aria-label="Поиск по заседаниям" value="${escMeeting(meetingsState.meetingQuery)}">
                <select id="meeting-status-filter" aria-label="Фильтр статуса заседаний">
                  <option value="all" ${meetingsState.meetingStatusFilter === 'all' ? 'selected' : ''}>Все статусы</option>
                  <option value="confirmed" ${meetingsState.meetingStatusFilter === 'confirmed' ? 'selected' : ''}>Готовые</option>
                  <option value="draft" ${meetingsState.meetingStatusFilter === 'draft' ? 'selected' : ''}>Повестка</option>
                  <option value="needs_review" ${meetingsState.meetingStatusFilter === 'needs_review' ? 'selected' : ''}>Проверить</option>
                </select>
              </div>
              <div id="meetings-list" class="meetings-list"><div class="empty-state">Загрузка…</div></div>
            </section>
            <section id="meeting-detail" class="meeting-detail-panel"><div class="empty-state">Выберите заседание слева.</div></section>
          </div>
        </div>
        <div class="meetings-subpanel ${meetingsState.activeTab === 'calendar' ? '' : 'hidden'}" data-meetings-tabpanel="calendar" role="tabpanel">
          <div id="meetings-calendar-root" class="meetings-calendar-root"><div class="empty-state">Загрузка календаря заседаний…</div></div>
        </div>
        <div class="meetings-subpanel ${meetingsState.activeTab === 'questions' ? '' : 'hidden'}" data-meetings-tabpanel="questions" role="tabpanel">
          <div id="meetings-questions-root" class="meetings-questions-root"><div class="empty-state">Загрузка вопросов…</div></div>
        </div>
      </section>
    `);
  }
  if (!$m('#meeting-modal-backdrop')) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="meeting-modal-backdrop" class="meeting-modal-backdrop hidden"></div>
      <section id="meeting-modal" class="meeting-modal hidden" role="dialog" aria-modal="true"></section>
      <div id="meeting-notice" class="meeting-notice hidden" role="status" aria-live="polite"></div>
    `);
  }
}

export function showMeetingNotice(message) {
  const notice = $m('#meeting-notice');
  if (!notice) return;
  notice.textContent = message;
  notice.classList.remove('hidden');
  clearTimeout(showMeetingNotice.timer);
  showMeetingNotice.timer = setTimeout(() => notice.classList.add('hidden'), 4500);
}

export function openMeetingModal(html) {
  const previous = $m('#meeting-modal');
  if (!previous) return;
  const modal = previous.cloneNode(false);
  previous.replaceWith(modal);
  modal.innerHTML = html;
  modal.className = 'meeting-modal';
  modal.removeAttribute('aria-labelledby');
  modal.classList.remove('hidden');
  $m('#meeting-modal-backdrop')?.classList.remove('hidden');
  document.body.classList.add('meeting-modal-open');
  requestAnimationFrame(() => {
    if (modal.isConnected && !modal.classList.contains('hidden') && !modal.contains(document.activeElement)) {
      modal.querySelector('input,select,textarea,button')?.focus();
    }
  });
  modal.dispatchEvent(new CustomEvent('meeting-modal-opened', { bubbles: true }));
}

export function closeMeetingModal() {
  const modal = $m('#meeting-modal');
  modal?.classList.add('hidden');
  modal?.classList.remove('meeting-template-editor-modal');
  $m('#meeting-modal-backdrop')?.classList.add('hidden');
  document.body.classList.remove('meeting-modal-open');
  modal?.dispatchEvent(new CustomEvent('meeting-modal-closed', { bubbles: true }));
}

export function settingsReady() {
  const s = meetingsState.settings;
  return Boolean(s?.protocol_template_version_id && s?.extract_template_version_id
    && s?.chairperson_person_id && s?.secretary_person_id && Number(s?.quorum) > 0);
}

export function agendaProposal(item) {
  try {
    return JSON.parse(item?.evidence_json || '{}')?.proposal || null;
  } catch {
    return null;
  }
}

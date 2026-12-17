// Project Memory & Identity Settings Dialog · Kafedra Planner

const CATEGORY_LABELS = {
  identity: 'Идентификация',
  direction: 'Направление',
  activity: 'Активность',
  rule: 'Правило',
  terminology: 'Термин',
  correction: 'Коррекция'
};

const DIRECTION_OPTIONS = [
  ['', 'Без привязки к направлению'],
  ['education', 'Учебная и методическая работа'],
  ['science', 'Научная деятельность'],
  ['organizational', 'Организационная работа'],
  ['everyday', 'Текущая и хозяйственная деятельность']
];

const TASK_OPTIONS = [
  ['chat', 'Чат ассистента'],
  ['plan-extract-v1', 'Извлечение мероприятий плана'],
  ['plan-department-selection-v1', 'Подбор мероприятий кафедры'],
  ['directive-v3', 'Разбор распоряжений'],
  ['protocol-extract-v1', 'Разбор протокола (воркер)'],
  ['protocol-analysis', 'Анализ протокола (ассистент)'],
  ['suggest-agenda', 'Формирование повестки заседания'],
  ['archive-query', 'Поиск по архиву'],
  ['report-synthesis', 'Составление отчёта'],
  ['ocr-corrections', 'Исправление OCR-ошибок'],
  ['academic-layout', 'Разбор структуры ведомости'],
  ['search-expand', 'Расширение поискового запроса']
];

let dialogEl = null;
let state = {
  data: null,
  activeTab: 'identity',
  editingEntryId: null,
  confirmDeleteId: null,
  filters: { category: '', origin: '', status: 'all' },
  preview: null,
  busy: false
};

function ensureStylesheet() {
  if (!document.querySelector('link[href*="project-memory.css"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/project-memory.css';
    document.head.append(link);
  }
}

async function apiJson(path, options = {}) {
  await window.kafedraAuthReady;
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `Ошибка HTTP ${response.status}`);
    error.code = payload?.error?.code || '';
    error.status = response.status;
    throw error;
  }
  return payload;
}

function broadcastUpdated(data) {
  window.dispatchEvent(new CustomEvent('kafedra-project-memory-updated', { detail: data }));
}

function formatDateTime(iso) {
  if (!iso) return 'ещё не выполнялось';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
}

function clearElement(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function showBanner(text, kind = 'info') {
  const banner = dialogEl?.querySelector('#pm-feedback');
  if (!banner) return;
  if (!text) {
    banner.textContent = '';
    banner.className = 'pm-banner hidden';
    return;
  }
  banner.textContent = text;
  banner.className = `pm-banner${kind === 'error' ? ' error' : kind === 'success' ? ' success' : ''}`;
}

function ensureDialog() {
  ensureStylesheet();
  if (dialogEl) return dialogEl;

  dialogEl = document.createElement('dialog');
  dialogEl.id = 'project-memory-dialog';
  dialogEl.className = 'pm-dialog';
  dialogEl.setAttribute('aria-labelledby', 'pm-dialog-title');

  dialogEl.innerHTML = `
    <header class="pm-header">
      <div>
        <div class="pm-eyebrow">Контекст ИИ-агента</div>
        <div class="pm-title-row">
          <h2 id="pm-dialog-title" class="pm-title">Память и идентификация проекта</h2>
          <span id="pm-rev-pill" class="pm-rev-pill">v0</span>
        </div>
      </div>
      <button id="pm-close-btn" class="pm-close-btn" type="button" aria-label="Закрыть">×</button>
    </header>

    <div class="pm-tabs" role="tablist" aria-label="Разделы памяти проекта">
      <button id="pm-tab-identity" class="pm-tab" type="button" role="tab" aria-selected="true" data-pm-tab="identity">Идентификация и поведение</button>
      <button id="pm-tab-entries" class="pm-tab" type="button" role="tab" aria-selected="false" data-pm-tab="entries">Записи и направления</button>
      <button id="pm-tab-preview" class="pm-tab" type="button" role="tab" aria-selected="false" data-pm-tab="preview">Проверка контекста</button>
    </div>

    <div class="pm-body">
      <div id="pm-readonly-note" class="pm-banner hidden">Редактирование памяти проекта доступно администратору. Вы можете просматривать настройки и проверять контекст задач.</div>
      <div id="pm-feedback" class="pm-banner hidden" role="status" aria-live="polite"></div>

      <section id="pm-panel-identity" class="pm-panel" role="tabpanel" aria-labelledby="pm-tab-identity">
        <form id="pm-profile-form" class="pm-form-grid">
          <div class="pm-field">
            <label for="pm-project-name">Название проекта / подразделения</label>
            <input id="pm-project-name" type="text" maxlength="200" placeholder="Например: Кафедра метеорологии">
          </div>
          <div class="pm-field">
            <label for="pm-project-code">Краткий код</label>
            <input id="pm-project-code" type="text" maxlength="64" placeholder="Например: 52kaf">
          </div>
          <div class="pm-field full">
            <label for="pm-mission-summary">Профиль деятельности</label>
            <textarea id="pm-mission-summary" rows="3" maxlength="2000" placeholder="Основные задачи, дисциплины и профиль подразделения"></textarea>
          </div>
          <div class="pm-field full">
            <label for="pm-agent-directives">Указания и корректировки для ИИ-агента</label>
            <textarea id="pm-agent-directives" rows="4" maxlength="4000" placeholder="Например: считать мероприятия без упоминания сторонних служб кандидатами на проверку; не сокращать номера приказов"></textarea>
            <span class="pm-help">Загружается во все задачи ИИ с высоким приоритетом, помогает уточнять терминологию и выводы модели.</span>
          </div>
          <div class="pm-field full">
            <label class="pm-check-row">
              <input id="pm-auto-sync" type="checkbox">
              <span>Автоматически обновлять память из деятельности кафедры</span>
            </label>
            <label class="pm-check-row">
              <input id="pm-identity-locked" type="checkbox">
              <span>Закрепить название и профиль вручную (не перезаписывать при автообновлении)</span>
            </label>
          </div>
          <div class="pm-field full">
            <div class="pm-actions-row">
              <button id="pm-sync-btn" class="secondary-button" type="button">Обновить из деятельности</button>
              <button id="pm-save-profile-btn" class="primary-button" type="submit">Сохранить настройки</button>
            </div>
          </div>
        </form>

        <h3 class="pm-section-title">Сводка деятельности по направлениям</h3>
        <div id="pm-sync-meta" class="pm-summary-meta"></div>
        <div class="pm-table-wrap">
          <table class="pm-table">
            <thead>
              <tr>
                <th>Направление</th>
                <th>Планы</th>
                <th>Поручения</th>
                <th>Наука</th>
                <th>Ключевые темы</th>
              </tr>
            </thead>
            <tbody id="pm-directions-tbody"></tbody>
          </table>
        </div>
      </section>

      <section id="pm-panel-entries" class="pm-panel hidden" role="tabpanel" aria-labelledby="pm-tab-entries">
        <details id="pm-add-details" class="pm-add-disclosure">
          <summary>Добавить правило, термин или коррекцию</summary>
          <form id="pm-add-entry-form" class="pm-form-grid">
            <div class="pm-field">
              <label for="pm-new-category">Категория</label>
              <select id="pm-new-category">
                <option value="rule">Правило</option>
                <option value="correction">Коррекция</option>
                <option value="terminology">Термин</option>
                <option value="direction">Направление</option>
                <option value="identity">Идентификация</option>
              </select>
            </div>
            <div class="pm-field">
              <label for="pm-new-direction">Направление</label>
              <select id="pm-new-direction"></select>
            </div>
            <div class="pm-field full">
              <label for="pm-new-title">Заголовок</label>
              <input id="pm-new-title" type="text" maxlength="240" required placeholder="Короткое правило или уточнение">
            </div>
            <div class="pm-field full">
              <label for="pm-new-content">Содержание для агента</label>
              <textarea id="pm-new-content" rows="3" maxlength="4000" required placeholder="Что модель должна учитывать при выполнении задач"></textarea>
            </div>
            <div class="pm-field full">
              <label class="pm-check-row">
                <input id="pm-new-pinned" type="checkbox">
                <span>Закрепить (передавать во все задачи независимо от темы)</span>
              </label>
            </div>
            <div class="pm-field full">
              <div class="pm-actions-row">
                <button id="pm-add-entry-btn" class="primary-button" type="submit">Добавить запись</button>
              </div>
            </div>
          </form>
        </details>

        <div class="pm-filters">
          <div class="pm-field">
            <label for="pm-filter-category">Категория</label>
            <select id="pm-filter-category">
              <option value="">Все категории</option>
              <option value="identity">Идентификация</option>
              <option value="direction">Направления</option>
              <option value="activity">Активность</option>
              <option value="rule">Правила</option>
              <option value="terminology">Термины</option>
              <option value="correction">Коррекции</option>
            </select>
          </div>
          <div class="pm-field">
            <label for="pm-filter-origin">Источник</label>
            <select id="pm-filter-origin">
              <option value="">Все источники</option>
              <option value="auto">Автонаблюдение</option>
              <option value="admin">Администратор</option>
            </select>
          </div>
          <div class="pm-field">
            <label for="pm-filter-status">Статус</label>
            <select id="pm-filter-status">
              <option value="all">Активные и скрытые</option>
              <option value="active">Только активные</option>
              <option value="muted">Только скрытые</option>
            </select>
          </div>
        </div>

        <div id="pm-entries-list" class="pm-entries-list"></div>
      </section>

      <section id="pm-panel-preview" class="pm-panel hidden" role="tabpanel" aria-labelledby="pm-tab-preview">
        <form id="pm-preview-form" class="pm-form-grid">
          <div class="pm-field">
            <label for="pm-preview-task">Тип задачи ИИ</label>
            <select id="pm-preview-task"></select>
          </div>
          <div class="pm-field">
            <label for="pm-preview-direction">Направление</label>
            <select id="pm-preview-direction"></select>
          </div>
          <div class="pm-field full">
            <label for="pm-preview-query">Пример запроса или фрагмент текста</label>
            <input id="pm-preview-query" type="text" maxlength="500" placeholder="Например: отчёт по публикациям НИР или ведомость группы">
          </div>
          <div class="pm-field full">
            <div class="pm-actions-row">
              <button id="pm-preview-btn" class="primary-button" type="submit">Проверить контекст</button>
            </div>
          </div>
        </form>
        <div id="pm-preview-output"></div>
      </section>
    </div>
  `;

  document.body.append(dialogEl);

  const dirSelects = [
    dialogEl.querySelector('#pm-new-direction'),
    dialogEl.querySelector('#pm-preview-direction')
  ];
  for (const select of dirSelects) {
    for (const [val, label] of DIRECTION_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      select.append(opt);
    }
  }
  const taskSelect = dialogEl.querySelector('#pm-preview-task');
  for (const [val, label] of TASK_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    taskSelect.append(opt);
  }

  dialogEl.querySelector('#pm-close-btn').addEventListener('click', () => dialogEl.close());
  dialogEl.addEventListener('click', (event) => {
    if (event.target === dialogEl) dialogEl.close();
  });

  dialogEl.querySelectorAll('[data-pm-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.pmTab));
  });

  dialogEl.querySelector('#pm-profile-form').addEventListener('submit', handleSaveProfile);
  for (const sel of ['#pm-project-name', '#pm-project-code', '#pm-mission-summary']) {
    dialogEl.querySelector(sel).addEventListener('input', () => {
      const lockBox = dialogEl.querySelector('#pm-identity-locked');
      if (lockBox) lockBox.checked = true;
    });
  }
  dialogEl.querySelector('#pm-sync-btn').addEventListener('click', handleManualSync);
  dialogEl.querySelector('#pm-add-entry-form').addEventListener('submit', handleCreateEntry);
  dialogEl.querySelector('#pm-preview-form').addEventListener('submit', handlePreviewContext);

  for (const [sel, key] of [
    ['#pm-filter-category', 'category'],
    ['#pm-filter-origin', 'origin'],
    ['#pm-filter-status', 'status']
  ]) {
    dialogEl.querySelector(sel).addEventListener('change', (event) => {
      state.filters[key] = event.target.value;
      renderEntries();
    });
  }

  return dialogEl;
}

function switchTab(tabName) {
  state.activeTab = tabName;
  if (!dialogEl) return;
  dialogEl.querySelectorAll('[data-pm-tab]').forEach((btn) => {
    const active = btn.dataset.pmTab === tabName;
    btn.setAttribute('aria-selected', String(active));
  });
  for (const id of ['identity', 'entries', 'preview']) {
    dialogEl.querySelector(`#pm-panel-${id}`).classList.toggle('hidden', id !== tabName);
  }
}

function renderProfile() {
  if (!dialogEl || !state.data) return;
  const { profile, autoSummary, memoryRevision, canEdit } = state.data;
  dialogEl.querySelector('#pm-rev-pill').textContent = `v${memoryRevision || 0}`;
  dialogEl.querySelector('#pm-readonly-note').classList.toggle('hidden', Boolean(canEdit));

  const nameInput = dialogEl.querySelector('#pm-project-name');
  const codeInput = dialogEl.querySelector('#pm-project-code');
  const missionInput = dialogEl.querySelector('#pm-mission-summary');
  const directivesInput = dialogEl.querySelector('#pm-agent-directives');
  const autoSyncInput = dialogEl.querySelector('#pm-auto-sync');
  const lockedInput = dialogEl.querySelector('#pm-identity-locked');
  const saveBtn = dialogEl.querySelector('#pm-save-profile-btn');
  const syncBtn = dialogEl.querySelector('#pm-sync-btn');

  nameInput.value = profile.projectName || '';
  codeInput.value = profile.projectCode || '';
  missionInput.value = profile.missionSummary || '';
  directivesInput.value = profile.agentDirectives || '';
  autoSyncInput.checked = Boolean(profile.autoSyncEnabled);
  lockedInput.checked = Boolean(profile.identityLocked);

  for (const el of [nameInput, codeInput, missionInput, directivesInput, autoSyncInput, lockedInput, saveBtn, syncBtn]) {
    el.disabled = !canEdit || state.busy;
  }

  const addDetails = dialogEl.querySelector('#pm-add-details');
  addDetails.classList.toggle('hidden', !canEdit);

  const metaEl = dialogEl.querySelector('#pm-sync-meta');
  const org = autoSummary?.organization || {};
  const meetings = autoSummary?.meetings || {};
  const academic = autoSummary?.academic || {};
  metaEl.textContent = `Последнее обновление: ${formatDateTime(profile.lastSyncedAt)} · Сотрудников: ${org.activeStaffCount ?? 0} · Заседаний: ${meetings.total ?? 0} · Дисциплин: ${academic.disciplinesCount ?? 0}`;

  const tbody = dialogEl.querySelector('#pm-directions-tbody');
  clearElement(tbody);
  const dirs = Array.isArray(autoSummary?.directions) ? autoSummary.directions : [];
  if (!dirs.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = 'Данных по направлениям пока нет. Нажмите «Обновить из деятельности» после добавления планов или поручений.';
    tr.append(td);
    tbody.append(tr);
    return;
  }
  for (const dir of dirs) {
    const tr = document.createElement('tr');
    const cells = [
      dir.label || dir.key,
      `${dir.planItemsActive ?? 0} / ${dir.planItemsTotal ?? 0}`,
      `${dir.assignmentsOpen ?? 0} / ${(dir.assignmentsOpen ?? 0) + (dir.assignmentsCompleted ?? 0)}`,
      String(dir.scientificCount ?? 0),
      (dir.topThemes || []).join('; ') || '—'
    ];
    cells.forEach((value, idx) => {
      const td = document.createElement('td');
      if (idx >= 1 && idx <= 3) td.className = 'pm-num';
      td.textContent = value;
      tr.append(td);
    });
    tbody.append(tr);
  }
}

function renderEntries() {
  if (!dialogEl || !state.data) return;
  const listEl = dialogEl.querySelector('#pm-entries-list');
  clearElement(listEl);

  const canEdit = Boolean(state.data.canEdit);
  const entries = (state.data.entries || []).filter((entry) => {
    if (state.filters.category && entry.category !== state.filters.category) return false;
    if (state.filters.origin && entry.origin !== state.filters.origin) return false;
    if (state.filters.status === 'active' && entry.status !== 'active') return false;
    if (state.filters.status === 'muted' && entry.status === 'active') return false;
    return true;
  });

  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'pm-entry-row';
    empty.textContent = 'Подходящих записей памяти пока нет.';
    listEl.append(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `pm-entry-row${entry.status !== 'active' ? ' is-muted' : ''}`;

    const head = document.createElement('div');
    head.className = 'pm-entry-head';

    const title = document.createElement('div');
    title.className = 'pm-entry-title';
    title.textContent = entry.title;

    const badges = document.createElement('div');
    badges.className = 'pm-badges';

    const catBadge = document.createElement('span');
    catBadge.className = 'pm-badge';
    catBadge.textContent = CATEGORY_LABELS[entry.category] || entry.category;
    badges.append(catBadge);

    const originBadge = document.createElement('span');
    originBadge.className = `pm-badge${entry.origin === 'admin' ? ' origin-admin' : ''}`;
    originBadge.textContent = entry.origin === 'admin' ? 'Админ' : 'Авто';
    badges.append(originBadge);

    if (entry.pinned) {
      const pinBadge = document.createElement('span');
      pinBadge.className = 'pm-badge pinned';
      pinBadge.textContent = 'Закреплено';
      badges.append(pinBadge);
    }
    if (entry.status !== 'active') {
      const statusBadge = document.createElement('span');
      statusBadge.className = 'pm-badge muted';
      statusBadge.textContent = entry.status === 'muted' ? 'Скрыто от ИИ' : 'В архиве';
      badges.append(statusBadge);
    }

    head.append(title, badges);
    row.append(head);

    if (state.editingEntryId === entry.id && canEdit) {
      const form = document.createElement('form');
      form.className = 'pm-form-grid';

      const titleField = document.createElement('div');
      titleField.className = 'pm-field full';
      const titleLabel = document.createElement('label');
      titleLabel.textContent = 'Заголовок';
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.maxLength = 240;
      titleInput.required = true;
      titleInput.value = entry.title;
      titleField.append(titleLabel, titleInput);

      const contentField = document.createElement('div');
      contentField.className = 'pm-field full';
      const contentLabel = document.createElement('label');
      contentLabel.textContent = 'Содержание';
      const contentInput = document.createElement('textarea');
      contentInput.rows = 3;
      contentInput.maxLength = 4000;
      contentInput.required = true;
      contentInput.value = entry.content;
      contentField.append(contentLabel, contentInput);

      const actions = document.createElement('div');
      actions.className = 'pm-entry-actions full';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'primary-button';
      saveBtn.textContent = 'Сохранить';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'secondary-button';
      cancelBtn.textContent = 'Отмена';
      cancelBtn.addEventListener('click', () => {
        state.editingEntryId = null;
        renderEntries();
      });
      actions.append(cancelBtn, saveBtn);
      form.append(titleField, contentField, actions);

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        await mutateEntry(entry.id, {
          title: titleInput.value,
          content: contentInput.value,
          revision: entry.revision
        }, () => { state.editingEntryId = null; });
      });
      row.append(form);
    } else {
      const content = document.createElement('div');
      content.className = 'pm-entry-content';
      content.textContent = entry.content;
      row.append(content);

      if (entry.hasAutoSnapshot && entry.origin === 'admin' && entry.evidence?.autoExtracted?.content) {
        const note = document.createElement('div');
        note.className = 'pm-auto-note';
        note.textContent = `Исходное автонаблюдение сохранено: ${entry.evidence.autoExtracted.content}`;
        row.append(note);
      }

      if (canEdit) {
        const actions = document.createElement('div');
        actions.className = 'pm-entry-actions';

        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'secondary-button';
        pinBtn.textContent = entry.pinned ? 'Открепить' : 'Закрепить';
        pinBtn.addEventListener('click', () => mutateEntry(entry.id, {
          pinned: !entry.pinned,
          revision: entry.revision
        }));

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'secondary-button';
        editBtn.textContent = 'Изменить';
        editBtn.addEventListener('click', () => {
          state.editingEntryId = entry.id;
          state.confirmDeleteId = null;
          renderEntries();
        });

        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'secondary-button';
        muteBtn.textContent = entry.status === 'active' ? 'Скрыть от ИИ' : 'Включить для ИИ';
        muteBtn.addEventListener('click', () => mutateEntry(entry.id, {
          status: entry.status === 'active' ? 'muted' : 'active',
          revision: entry.revision
        }));

        actions.append(pinBtn, editBtn, muteBtn);

        if (entry.origin === 'admin' && entry.hasAutoSnapshot) {
          const resetBtn = document.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'quiet-button';
          resetBtn.textContent = 'Вернуть автонаблюдение';
          resetBtn.addEventListener('click', () => resetEntry(entry.id, entry.revision));
          actions.append(resetBtn);
        }

        if (state.confirmDeleteId === entry.id) {
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'secondary-button';
          confirmBtn.textContent = 'Подтвердить удаление';
          confirmBtn.addEventListener('click', () => deleteEntry(entry.id, entry.revision));

          const cancelDelBtn = document.createElement('button');
          cancelDelBtn.type = 'button';
          cancelDelBtn.className = 'quiet-button';
          cancelDelBtn.textContent = 'Отмена';
          cancelDelBtn.addEventListener('click', () => {
            state.confirmDeleteId = null;
            renderEntries();
          });
          actions.append(confirmBtn, cancelDelBtn);
        } else {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'quiet-button';
          delBtn.textContent = 'Удалить';
          delBtn.addEventListener('click', () => {
            state.confirmDeleteId = entry.id;
            renderEntries();
          });
          actions.append(delBtn);
        }

        row.append(actions);
      }
    }

    listEl.append(row);
  }
}

function renderPreview() {
  if (!dialogEl) return;
  const outputEl = dialogEl.querySelector('#pm-preview-output');
  clearElement(outputEl);
  if (!state.preview) return;

  const meta = document.createElement('div');
  meta.className = 'pm-summary-meta';
  meta.textContent = `Ревизия памяти: v${state.preview.memoryRevision || 0} · Хеш: ${String(state.preview.memoryHash || '').slice(0, 12)} · Выбрано записей: ${(state.preview.selectedEntries || []).length}`;
  outputEl.append(meta);

  if (state.preview.selectedEntries?.length) {
    const list = document.createElement('div');
    list.className = 'pm-entries-list';
    for (const item of state.preview.selectedEntries) {
      const row = document.createElement('div');
      row.className = 'pm-entry-row';
      const head = document.createElement('div');
      head.className = 'pm-entry-head';
      const title = document.createElement('strong');
      title.textContent = item.title;
      const score = document.createElement('span');
      score.className = 'pm-badge';
      score.textContent = `релевантность: ${item.score ?? 0}`;
      head.append(title, score);
      row.append(head);
      list.append(row);
    }
    outputEl.append(list);
  }

  const pre = document.createElement('pre');
  pre.className = 'pm-prompt-pre';
  pre.textContent = state.preview.promptText || '(Контекст памяти пуст)';
  outputEl.append(pre);
}

async function refreshData() {
  const data = await apiJson('/api/project-memory');
  state.data = data;
  renderProfile();
  renderEntries();
  broadcastUpdated(data);
  return data;
}

async function handleSaveProfile(event) {
  event.preventDefault();
  if (!state.data?.canEdit || state.busy) return;
  const payload = {
    revision: state.data.profile.revision,
    projectName: dialogEl.querySelector('#pm-project-name').value,
    projectCode: dialogEl.querySelector('#pm-project-code').value,
    missionSummary: dialogEl.querySelector('#pm-mission-summary').value,
    agentDirectives: dialogEl.querySelector('#pm-agent-directives').value,
    autoSyncEnabled: dialogEl.querySelector('#pm-auto-sync').checked,
    identityLocked: dialogEl.querySelector('#pm-identity-locked').checked
  };
  state.busy = true;
  showBanner('');
  renderProfile();
  try {
    const updated = await apiJson('/api/project-memory/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    state.data = updated;
    broadcastUpdated(updated);
    showBanner(`Настройки сохранены (версия памяти v${updated.memoryRevision}).`, 'success');
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
  }
}

async function handleManualSync() {
  if (!state.data?.canEdit || state.busy) return;
  state.busy = true;
  showBanner('');
  renderProfile();
  try {
    const updated = await apiJson('/api/project-memory/sync', { method: 'POST' });
    state.data = updated;
    broadcastUpdated(updated);
    showBanner(`Память обновлена из деятельности кафедры (v${updated.memoryRevision}).`, 'success');
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
    renderEntries();
  }
}

async function handleCreateEntry(event) {
  event.preventDefault();
  if (!state.data?.canEdit || state.busy) return;
  state.busy = true;
  showBanner('');
  try {
    const category = dialogEl.querySelector('#pm-new-category').value;
    const directionKey = dialogEl.querySelector('#pm-new-direction').value;
    const titleInput = dialogEl.querySelector('#pm-new-title');
    const contentInput = dialogEl.querySelector('#pm-new-content');
    const pinnedInput = dialogEl.querySelector('#pm-new-pinned');
    await apiJson('/api/project-memory/entries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        category,
        directionKey,
        title: titleInput.value,
        content: contentInput.value,
        pinned: pinnedInput.checked
      })
    });
    titleInput.value = '';
    contentInput.value = '';
    pinnedInput.checked = false;
    await refreshData();
    showBanner('Запись добавлена в память проекта.', 'success');
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
  }
}

async function mutateEntry(entryId, patch, onSuccess = null) {
  if (!state.data?.canEdit || state.busy) return;
  state.busy = true;
  showBanner('');
  try {
    await apiJson(`/api/project-memory/entries/${encodeURIComponent(entryId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch)
    });
    if (onSuccess) onSuccess();
    await refreshData();
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
  }
}

async function resetEntry(entryId, revision) {
  if (!state.data?.canEdit || state.busy) return;
  state.busy = true;
  showBanner('');
  try {
    await apiJson(`/api/project-memory/entries/${encodeURIComponent(entryId)}/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision })
    });
    await refreshData();
    showBanner('Восстановлено исходное автонаблюдение.', 'success');
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
  }
}

async function deleteEntry(entryId, revision) {
  if (!state.data?.canEdit || state.busy) return;
  state.busy = true;
  showBanner('');
  try {
    await apiJson(`/api/project-memory/entries/${encodeURIComponent(entryId)}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision })
    });
    state.confirmDeleteId = null;
    await refreshData();
    showBanner('Запись удалена.', 'success');
  } catch (error) {
    showBanner(error.message, 'error');
  } finally {
    state.busy = false;
    renderProfile();
  }
}

async function handlePreviewContext(event) {
  event.preventDefault();
  showBanner('');
  try {
    const result = await apiJson('/api/project-memory/preview-context', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId: dialogEl.querySelector('#pm-preview-task').value,
        direction: dialogEl.querySelector('#pm-preview-direction').value,
        query: dialogEl.querySelector('#pm-preview-query').value
      })
    });
    state.preview = result;
    renderPreview();
  } catch (error) {
    showBanner(error.message, 'error');
  }
}

export async function loadSummary({ quiet = true } = {}) {
  try {
    const data = await apiJson('/api/project-memory');
    state.data = data;
    broadcastUpdated(data);
    return data;
  } catch (error) {
    if (!quiet) throw error;
    return null;
  }
}

export async function open(initialTab = 'identity') {
  const dlg = ensureDialog();
  switchTab(initialTab);
  showBanner('');
  if (!dlg.open) dlg.showModal();
  try {
    await refreshData();
  } catch (error) {
    showBanner(error.message, 'error');
  }
}

if (typeof window !== 'undefined') {
  window.kafedraProjectMemory = { open, loadSummary };
}

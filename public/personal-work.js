import { dateKey, personalViews } from './personal-work-views.js';
import { proposalQueue } from './personal-work-proposals.js';

const shell = `
  <div id="work-scopes" role="group" aria-label="Поручения" hidden>
    <button id="work-personal" type="button" aria-controls="personal-work">Моя работа</button>
    <button id="work-all" type="button" aria-controls="work-catalog">Все поручения</button>
    <button id="work-proposals" type="button" aria-controls="specialty-proposals" hidden>Назначения<span id="proposal-count"></span></button>
  </div>
  <section id="personal-work" aria-label="Моя работа" hidden>
    <div class="pw-tools">
      <div class="segmented" role="group" aria-label="Моя работа">
        <button class="segment" data-personal-tab="board" type="button">Доска</button>
        <button class="segment" data-personal-tab="calendar" type="button">Календарь</button>
        <button class="segment" data-personal-tab="team" type="button">Занятость коллег</button>
      </div>
      <div class="pw-actions">
        <button type="button" id="personal-refresh" class="text-button">Обновить</button>
        <button type="button" id="personal-add-event" class="secondary-button" aria-controls="personal-create">+ Событие</button>
        <button type="button" id="personal-add-task" class="primary-button" aria-controls="personal-create">+ Задача</button>
      </div>
    </div>
    <form id="personal-create" hidden>
      <fieldset>
        <legend></legend>
        <label class="field pw-title"><span>Название</span><input type="text" name="title" maxlength="300" required></label>
        <label class="field pw-date-field"><span id="personal-date-label"></span><input type="date" name="date" min="1000-01-01" max="9999-12-31"></label>
        <label class="field"><span>Начало</span><input type="time" name="startTime"></label>
        <label class="field"><span>Окончание</span><input type="time" name="endTime"></label>
        <div class="pw-actions">
          <button type="submit" class="primary-button">Добавить</button>
          <button type="button" id="personal-cancel" class="quiet-button">Отмена</button>
        </div>
        <div class="pw-inline">
          <span class="pw-hint">Коллеги увидят название и время в разделе занятости.</span>
          <details hidden><summary>Отменить событие</summary><button type="button" id="personal-remove" class="secondary-button">Снять с календаря</button></details>
        </div>
        <span role="alert"></span>
      </fieldset>
    </form>
    <div id="personal-status" role="status"></div>
    <div id="personal-error" role="alert"></div>
    <div id="personal-content"></div>
  </section>
  <section id="specialty-proposals" aria-label="Назначения по специализации" hidden></section>`;

function freshState() {
  return { tab: 'board', month: dateKey().slice(0, 7), day: '', employee: '', request: 0 };
}

export function installPersonalWork({ api, esc, directionLabel, openCatalog, closeCatalog }) {
  const panel = document.querySelector('[data-view-panel="work"]');
  const find = selector => panel.querySelector(selector);
  find('#work-catalog').insertAdjacentHTML('beforebegin', shell);
  const root = find('#personal-work'), scopes = find('#work-scopes'), content = find('#personal-content');
  const form = find('#personal-create'), field = form.elements;
  const status = find('#personal-status'), error = find('#personal-error');
  const views = personalViews({ esc, directionLabel });
  const proposals = proposalQueue({ api, esc, directionLabel, root: find('#specialty-proposals') });
  let state;

  function reset(auth) {
    state = freshState();
    state.personId = auth?.authenticated && auth.user?.person?.id;
    state.defaultScope = state.personId && auth.role === 'staff' ? 'work-personal' : 'work-all';
    scopes.hidden = !state.personId;
    find('#work-proposals').hidden = !state.personId || !['admin', 'manager'].includes(auth.role);
    proposals.reset();
    closeForm();
    content.replaceChildren();
    status.textContent = error.textContent = '';
    setScope(state.defaultScope);
  }

  function setScope(id) {
    for (const button of scopes.querySelectorAll('button')) {
      const active = button.id === id;
      button.setAttribute('aria-pressed', String(active));
      find('#' + button.getAttribute('aria-controls')).hidden = !active;
    }
    state.scope = id;
  }

  function open(id = state.defaultScope) {
    state.request++;
    closeCatalog();
    setScope(id);
    if (id === 'work-all') openCatalog();
    if (id === 'work-personal') load();
    if (!find('#work-proposals').hidden) proposals.load({ reuse: true });
  }

  function render() {
    for (const button of root.querySelectorAll('[data-personal-tab]')) {
      const selected = button.dataset.personalTab === state.tab;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    if (!state.data) return;
    const { data, tab, month, day, employee } = state;
    content.innerHTML = tab === 'board' ? views.board(data.tasks)
      : tab === 'calendar' ? views.calendar(data, month, day)
        : views.team(data, month, employee);
  }

  function showError(message) {
    error.innerHTML = `${esc(message)} <button type="button" class="text-button" data-personal-retry>Обновить данные</button>`;
  }

  async function load() {
    const current = state, sequence = ++state.request, focusTask = state.focusTask;
    state.focusTask = null;
    const valid = () => current === state && sequence === state.request;
    content.setAttribute('aria-busy', 'true');
    error.textContent = '';
    if (!state.data) {
      render();
      content.textContent = 'Загружаем задачи и календарь…';
    }
    try {
      const result = await api(`/api/personal-work?month=${state.month}`);
      if (!valid()) return false;
      if (!result?.personId || result.personId !== state.personId) throw new Error('Сотрудник изменился. Обновите страницу.');
      state.data = result;
      if (!result.team.some(member => member.id === state.employee)) state.employee = '';
      render();
      if (focusTask && state.tab === 'board' && document.activeElement === document.body) {
        const card = content.querySelector(`[data-personal-task="${CSS.escape(focusTask.id)}"][data-task-kind="${focusTask.kind}"]`);
        card?.querySelector('.pw-open')?.focus();
      }
      return true;
    } catch (err) {
      if (valid()) {
        state.data = null;
        content.replaceChildren();
        showError(err.message);
      }
      return false;
    } finally {
      if (valid()) content.setAttribute('aria-busy', 'false');
    }
  }

  function changeDay(day) {
    state.day = day;
    render();
    find(`[data-personal-day="${day || state.month + '-01'}"]`)?.focus({ preventScroll: true });
  }

  async function shiftMonth(amount) {
    const [y, m] = state.month.split('-').map(Number);
    const start = amount ? dateKey(new Date(y, m - 1 + amount, 1)) : dateKey();
    if (!/^[1-9]\d{3}-/.test(start)) return;
    state.month = start.slice(0, 7);
    state.day = !amount && state.tab === 'calendar' ? start : '';
    state.data = null;
    if (await load()) find(`[data-month-shift="${amount}"]`)?.focus({ preventScroll: true });
  }

  function closeForm() {
    form.reset();
    form.hidden = true;
    find('#personal-create fieldset').disabled = false;
    find('#personal-create [role="alert"]').textContent = '';
    find('#personal-create details').open = false;
    state.editor = null;
  }

  function edit(kind, item = null, fromCalendar = false) {
    const current = state.editor;
    if (current?.pending) return;
    if (current?.dirty) {
      if (current.kind !== kind || current.item?.id !== item?.id) {
        find('#personal-create [role="alert"]').textContent = 'Сохраните изменения или нажмите «Отмена», чтобы открыть другую запись.';
      }
      field.title.focus();
      return;
    }
    if (current) closeForm();
    const event = kind === 'event';
    state.editor = { kind, item, fromCalendar, trigger: document.activeElement };
    find('#personal-create legend').textContent = event
      ? item ? 'Изменить событие' : 'Новое событие'
      : item ? 'Изменить задачу' : 'Новая задача';
    field.title.value = item?.title || '';
    field.date.required = event;
    const selected = state.tab === 'calendar' ? state.day || (dateKey().startsWith(state.month) ? dateKey() : state.month + '-01') : '';
    field.date.value = item ? item.dueDate || item.startsAt?.slice(0, 10) || '' : selected || (event ? dateKey() : '');
    find('#personal-date-label').textContent = event ? 'Дата' : 'Срок, если есть';
    for (const input of [field.startTime, field.endTime]) input.closest('label').hidden = !event;
    field.startTime.value = item?.startsAt?.slice(11, 16) || '';
    field.endTime.value = item?.endsAt?.slice(11, 16) || '';
    find('#personal-create details').hidden = !(item && event);
    find('#personal-create [type="submit"]').textContent = item ? 'Сохранить' : 'Добавить';
    form.hidden = false;
    status.textContent = '';
    field.title.focus();
  }

  function updated() {
    window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
  }

  async function save(cancelEvent = false) {
    const editor = state.editor;
    if (!editor || editor.pending) return;
    const { item, kind, fromCalendar } = editor;
    const title = field.title.value.trim(), date = field.date.value;
    const startTime = field.startTime.value, endTime = field.endTime.value;
    const feedback = find('#personal-create [role="alert"]');
    feedback.textContent = '';
    if (!cancelEvent && !title) {
      feedback.textContent = 'Укажите название.';
      field.title.focus();
      return;
    }
    if (!cancelEvent && endTime && (!startTime || endTime <= startTime)) {
      feedback.textContent = 'Укажите начало события и более позднее время окончания.';
      (startTime ? field.endTime : field.startTime).focus();
      return;
    }
    const input = { title, date, kind, startTime, endTime };
    const payload = JSON.stringify(input);
    if (editor.payload !== payload) {
      editor.payload = payload;
      editor.requestId = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    }
    let path = '/api/personal-work', body = { ...input, requestId: editor.requestId };
    if (item && kind === 'task') {
      path = `/api/personal-work/tasks/${encodeURIComponent(item.id)}`;
      body = { title, date, revision: item.revision };
    } else if (item) {
      path = `/api/calendar/${encodeURIComponent(item.id)}`;
      body = cancelEvent ? { revision: item.revision, status: 'cancelled' } : {
        title, startsAt: startTime ? date + 'T' + startTime : date,
        endsAt: endTime ? date + 'T' + endTime : null, allDay: !startTime, revision: item.revision
      };
    }

    editor.pending = true;
    find('#personal-create fieldset').disabled = true;
    try {
      const result = await api(path, { method: item ? 'PATCH' : 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      if (editor !== state.editor) return;
      if (!result.id) throw new Error('Сохранение не подтверждено. Повторите действие.');
      closeForm();
      status.textContent = cancelEvent ? 'Событие снято с календаря.' : item ? 'Изменения сохранены.' : kind === 'task' ? 'Задача добавлена.' : 'Событие добавлено.';
      if (kind === 'event' || (date && state.tab === 'calendar')) {
        state.tab = 'calendar';
        if (!cancelEvent) { state.month = date.slice(0, 7); state.day = date; }
      } else state.tab = 'board';
      updated();
      if (fromCalendar && panel.classList.contains('active') && !root.hidden) window.kafedraSetView('calendar');
      else if (!root.hidden) find(`[data-personal-tab="${state.tab}"]`)?.focus();
    } catch (err) {
      if (editor === state.editor) {
        feedback.textContent = err.message;
        if (item && err.status === 409) {
          feedback.textContent += ' Скопируйте нужный текст, нажмите «Отмена» и откройте запись заново.';
          load();
        }
      }
    } finally {
      if (editor === state.editor) {
        editor.pending = false;
        find('#personal-create fieldset').disabled = false;
      }
    }
  }

  async function transition(button, task) {
    const { id, kind, status: expectedStatus } = task;
    const action = button.dataset.personalAction;
    if (state.moving) return;
    const current = state;
    state.moving = true;
    const buttons = content.querySelectorAll('[data-personal-action]');
    for (const element of buttons) element.disabled = true;
    status.textContent = 'Сохраняем…';
    try {
      const result = await api('/api/personal-work/transition', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, kind, action, expectedStatus })
      });
      if (current !== state) return;
      if (result.id !== id) throw new Error('Сохранение не подтверждено.');
      status.textContent = { start: 'Задача в работе.', complete: 'Задача выполнена.', reopen: 'Задача возвращена к выполнению.' }[action];
      if (panel.classList.contains('active') && !root.hidden) state.focusTask = { id, kind };
      updated();
    } catch (err) {
      if (current !== state) return;
      status.textContent = '';
      showError(err.message);
    } finally {
      current.moving = false;
      if (content.getAttribute('aria-busy') !== 'true') {
        for (const element of buttons) element.disabled = false;
      }
    }
  }

  function refresh() {
    if (!find('#work-proposals').hidden) proposals.load();
    if (state.scope === 'work-personal') return load();
    if (state.scope === 'work-proposals') return;
    return window.loadWork();
  }

  scopes.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button && !button.hidden) open(button.id);
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { personalTab, monthShift, personalDay, personalEvent, personalAction } = button.dataset;
    if (personalTab) {
      state.tab = personalTab;
      render();
    } else if (monthShift !== undefined) shiftMonth(Number(monthShift));
    else if (personalDay !== undefined) changeDay(personalDay);
    else if (button.matches('#personal-refresh, [data-personal-retry]')) load();
    else if (button.id === 'personal-add-task') edit('task');
    else if (button.id === 'personal-add-event') edit('event');
    else if (button.id === 'personal-remove') save(true);
    else if (button.id === 'personal-cancel') {
      const { trigger, fromCalendar } = state.editor;
      closeForm();
      if (fromCalendar) window.kafedraSetView('calendar');
      else trigger?.focus();
    } else if (personalEvent) edit('event', state.data.events.find(entry => entry.id === personalEvent));
    else if (personalAction || button.matches('[data-personal-edit]')) {
      const card = button.closest('[data-personal-task]');
      const task = state.data.tasks.find(entry => entry.id === card.dataset.personalTask && entry.kind === card.dataset.taskKind);
      if (personalAction) transition(button, task);
      else edit('task', task);
    }
  });
  root.addEventListener('change', event => {
    if (event.target.id !== 'personal-member') return;
    state.employee = event.target.value;
    render();
    find('#personal-member')?.focus({ preventScroll: true });
  });
  form.addEventListener('submit', event => { event.preventDefault(); save(); });
  form.addEventListener('input', () => { if (state.editor) state.editor.dirty = true; });
  window.addEventListener('kafedra:personal-edit', async event => {
    if (!state.personId) return;
    const { kind, id, date } = event.detail;
    window.kafedraSetView('work');
    state.tab = kind === 'event' ? 'calendar' : 'board';
    state.month = date.slice(0, 7);
    state.day = date.slice(0, 10);
    setScope('work-personal');
    if (!await load()) return;
    const item = (kind === 'event' ? state.data.events : state.data.tasks).find(entry => entry.id === id);
    if (!item?.revision) showError('Запись недоступна для изменения.');
    else edit(kind, item, true);
  });
  for (const name of ['kafedra-profiles-changed', 'kafedra:lifecycle-changed', 'directive-point-changed', 'kafedra:calendar-updated']) {
    window.addEventListener(name, () => {
      if (!panel.classList.contains('active')) return;
      if (state.scope !== 'work-all') refresh();
      else if (!find('#work-proposals').hidden) proposals.load();
    });
  }
  reset(window.kafedraAuthContext);
  return { reset, open, refresh };
}

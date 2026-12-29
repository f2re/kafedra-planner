export function dateKey(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, '0')).join('-');
}

export function dateLabel(value, options = { day: 'numeric', month: 'short', year: 'numeric' }) {
  if (!value) return 'Без срока';
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00`);
  return Number.isNaN(date.getTime()) ? 'Дата не указана' : date.toLocaleDateString('ru-RU', options);
}

function timeLabel(item) {
  if (item.allDay || !item.startsAt?.includes('T')) return 'Весь день';
  const start = item.startsAt.slice(11, 16);
  return item.endsAt ? `${start}–${item.endsAt.slice(11, 16)}` : start;
}

const lanes = { open: 'К выполнению', in_progress: 'В работе', completed: 'Выполнено' };
const transitions = { start: 'Взять в работу', complete: 'Выполнено', reopen: 'Вернуть в работу' };
const otherStates = { rework: 'На доработке', submitted: 'Отчёт представлен', returned: 'Возвращено' };
export const taskLane = status => status === 'completed' ? 'completed'
  : ['submitted', 'in_progress'].includes(status) ? 'in_progress' : 'open';

const icons = {
  search: '<circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/>',
  start: '<path d="m9 6 8 6-8 6z"/><circle cx="12" cy="12" r="10"/>',
  complete: '<circle cx="12" cy="12" r="9.5"/><path d="m7.8 12 2.8 3 5.8-6"/>',
  reopen: '<path d="M4 10a8 8 0 1 1 2 8M4 4v6h6"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="16" rx="3"/><path d="M8 3v4m8-4v4M4 10h16"/>',
  plus: '<path d="M5 12h14M12 5v14"/>'
};

export function symbol(name) {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

function dateText(value, status, today) {
  if (!value) return 'Без срока';
  const key = value.slice(0, 10);
  const label = dateLabel(value, key.slice(0, 4) === today.slice(0, 4) ? { day: 'numeric', month: 'short' } : undefined);
  if (status === 'completed') return label;
  if (key < today) return 'Просрочено · ' + label;
  if (key === today) return 'Сегодня · ' + label;
  const tomorrow = new Date(today + 'T12:00:00');
  tomorrow.setDate(tomorrow.getDate() + 1);
  return key === dateKey(tomorrow) ? 'Завтра · ' + label : label;
}

export function personalViews({ esc, directionLabel }) {
  const taskButton = task => `data-work-id="${esc(task.id)}" data-work-kind="${esc(task.kind)}"`;
  const source = task => [otherStates[task.status], task.sourceKind !== 'manual' && task.direction && directionLabel(task.direction),
    task.sourceTitle].filter(Boolean).join(' · ');

  function taskCard(task, today) {
    const { status, title, dueDate } = task;
    const late = status !== 'completed' && dueDate && dueDate.slice(0, 10) < today;
    const actions = status === 'completed' ? ['reopen'] : ['open', 'overdue', 'rework'].includes(status) ? ['start', 'complete'] : ['complete'];
    return `<article data-personal-task="${esc(task.id)}" data-task-kind="${esc(task.kind)}" class="pw-card">
      <button type="button" class="pw-open" ${taskButton(task)}>
        <strong>${esc(title)}</strong><span class="pw-hint">${esc(source(task))}</span>
      </button>
      <div class="pw-inline">
        <span class="pw-date${late ? ' pw-late' : ''}" title="${esc(dateLabel(dueDate))}">${symbol('calendar')}${esc(dateText(dueDate, status, today))}</span>
        ${task.sourceKind === 'manual' && task.revision && status !== 'completed' ? '<button type="button" class="text-button" data-personal-edit>Изменить</button>' : ''}
      </div>
      <div class="pw-actions">${actions.map(action => `<button type="button" class="${action === 'start' || (action === 'complete' && actions.length === 1) ? 'secondary-button' : 'text-button'}" data-personal-action="${action}">${symbol(action)}${transitions[action]}</button>`).join('')}</div>
    </article>`;
  }

  function board(tasks, selected, query) {
    const today = dateKey();
    const term = query.trim().toLocaleLowerCase('ru');
    const columns = Object.entries(lanes).map(([value, label]) => ({
      value, label, items: tasks.filter(task => taskLane(task.status) === value &&
        (!term || (task.title + ' ' + source(task)).toLocaleLowerCase('ru').includes(term)))
    }));
    const active = selected || columns.find(c => c.items.length)?.value || 'open';
    const count = columns.reduce((n, c) => n + c.items.length, 0);
    if (term && !count) return '<p class="pw-empty" role="status">По этому запросу задач нет. Измените запрос или очистите поиск.</p>';
    if (!tasks.length) return '<p class="pw-empty">Пока нет задач. Здесь появятся назначенные вам поручения. Свою задачу можно добавить без срока.</p>';
    return `<div class="pw-lanes" role="group" aria-label="Состояние задач">
      ${columns.map(({value, label, items}) => `<button type="button" data-pw-lane="${value}" aria-pressed="${active === value}" aria-controls="pw-lane-${value}">${label}<span>${items.length}</span></button>`).join('')}
    </div>
    <div class="pw-board">${columns.map(({value, label, items}) =>
      `<section data-personal-column="${value}" id="pw-lane-${value}" aria-label="${label}" class="${active === value ? 'pw-current' : ''}">
        <h3>${label}<span>${items.length}</span></h3>
        ${items.map(task => taskCard(task, today)).join('') || '<p class="pw-empty">Нет задач</p>'}
      </section>`
    ).join('')}</div>`;
  }

  function monthBar(month) {
    return `<div class="pw-month">
      <button type="button" class="icon-button" data-month-shift="-1" aria-label="Предыдущий месяц">‹</button>
      <strong>${dateLabel(`${month}-01`, { month: 'long', year: 'numeric' })}</strong>
      <button type="button" class="icon-button" data-month-shift="1" aria-label="Следующий месяц">›</button>
      <button class="text-button" type="button" data-month-shift="0">Сегодня</button>
    </div>`;
  }

  function calendar({ tasks, events }, month, day) {
    const entries = [
      ...tasks.filter(task => task.dueDate?.startsWith(month)).map(task => ({ ...task, startsAt: task.dueDate })),
      ...events.map(event => ({ ...event, kind: 'event' }))
    ].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    const byDay = new Map();
    for (const entry of entries) {
      const key = entry.startsAt.slice(0, 10);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(entry);
    }
    const [year, number] = month.split('-').map(Number);
    const offset = (new Date(year, number - 1, 1).getDay() + 6) % 7;
    const dates = Array.from({ length: new Date(year, number, 0).getDate() }, (_, i) => {
      const key = `${month}-${String(i + 1).padStart(2, '0')}`;
      const count = byDay.get(key)?.length || 0;
      return `<button type="button" data-personal-day="${key}" aria-label="${dateLabel(key)}, записей ${count}"
          tabindex="${(day || (dateKey().startsWith(month) ? dateKey() : month + '-01')) === key ? 0 : -1}" aria-pressed="${day === key}" ${key === dateKey() ? 'aria-current="date"' : ''}>
        ${i + 1}${count ? `<small>${count}</small>` : ''}
      </button>`;
    });
    const agenda = (day ? [day] : [...byDay.keys()]).map(key => `<section class="pw-day">
      <h3>${dateLabel(key, { weekday: 'short', day: 'numeric', month: 'long' })}</h3>
      ${(byDay.get(key) || []).map(item => item.kind === 'event'
        ? `<button type="button" class="pw-entry" data-personal-event="${esc(item.id)}"><span>${esc(timeLabel(item))}</span><strong>${esc(item.title)}</strong></button>`
        : `<button type="button" class="pw-entry" ${taskButton(item)}><span>${otherStates[item.status] || lanes[taskLane(item.status)]}</span><strong>${esc(item.title)}</strong></button>`
      ).join('') || '<span class="pw-hint">На этот день записей нет.</span>'}
    </section>`).join('');
    return `<div class="pw-calendar">
      <div>
        ${monthBar(month)}
        <div class="pw-days">
          ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map(d => `<span>${d}</span>`).join('')}
          ${'<i></i>'.repeat(offset)}${dates.join('')}
        </div>
        ${day ? '<button type="button" class="text-button" data-personal-day="">Весь месяц</button>' : ''}
      </div>
      <div class="pw-agenda" aria-label="Записи календаря">${agenda || '<p class="pw-hint">На этот месяц записей нет. Выберите день и добавьте задачу или событие.</p>'}</div>
    </div>`;
  }

  function team({ team, personId }, month, employee) {
    const people = team.filter(person => !employee || person.id === employee);
    return `<div class="pw-inline">
      ${monthBar(month)}
      <label class="field"><span>Сотрудник</span><select id="personal-member">
        <option value="">Все сотрудники</option>
        ${team.map(person => `<option value="${esc(person.id)}" ${employee === person.id ? 'selected' : ''}>${esc(person.displayName)}</option>`).join('')}
      </select></label>
    </div>
    <div class="pw-team">
      ${people.map(person => `<section data-team-person="${esc(person.id)}">
        <h3>${esc(person.displayName)}${person.id === personId ? ' (вы)' : ''}</h3>
        <div>${person.items.map(item => {
          const date = item.startsAt ? dateLabel(item.startsAt, item.startsAt.startsWith(month) ? { day: 'numeric', month: 'short' } : undefined) : 'Без срока';
          const info = item.kind === 'event' ? timeLabel(item) : otherStates[item.status] || lanes[item.status];
          return `<div class="pw-entry"><span>${date}${info ? `<span class="pw-entry-info">${esc(info)}</span>` : ''}</span><strong>${esc(item.title)}</strong></div>`;
        }).join('') || '<span class="pw-hint">Записей нет</span>'}</div>
      </section>`).join('') || '<p class="pw-hint">Нет сотрудников для показа.</p>'}
    </div>`;
  }

  return { board, calendar, team };
}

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
function lane(status) {
  return status === 'completed' || status === 'in_progress' ? status : status === 'submitted' ? 'in_progress' : 'open';
}

export function personalViews({ esc, directionLabel }) {
  const taskButton = task => `data-work-id="${esc(task.id)}" data-work-kind="${esc(task.kind)}"`;

  function taskCard(task) {
    const { status, title, sourceTitle, direction, dueDate } = task;
    const late = status !== 'completed' && dueDate && dueDate.slice(0, 10) < dateKey();
    const actions = status === 'completed' ? ['reopen'] : ['open', 'overdue', 'rework'].includes(status) ? ['start', 'complete'] : ['complete'];
    const origin = [otherStates[status], task.sourceKind !== 'manual' && direction && directionLabel(direction), sourceTitle].filter(Boolean).join(' · ');
    return `<article data-personal-task="${esc(task.id)}" data-task-kind="${esc(task.kind)}" class="pw-card">
      <button type="button" class="pw-open" ${taskButton(task)}>
        <strong>${esc(title)}</strong><span class="pw-hint">${esc(origin)}</span>
      </button>
      <div class="pw-inline">
        <span class="pw-date${late ? ' pw-late' : ''}">${late ? 'Просрочено · ' : ''}${dateLabel(dueDate)}</span>
        ${task.sourceKind === 'manual' && task.revision && status !== 'completed' ? '<button type="button" class="text-button" data-personal-edit>Изменить</button>' : ''}
      </div>
      <div class="pw-actions">${actions.map((action, i) => `<button type="button" class="${i === 0 && action !== 'reopen' ? 'secondary-button' : 'text-button'}" data-personal-action="${action}">${transitions[action]}</button>`).join('')}</div>
    </article>`;
  }

  function board(tasks) {
    return `<div class="pw-board">${Object.entries(lanes).map(([value, label]) => {
      const items = tasks.filter(task => lane(task.status) === value);
      return `<section data-personal-column="${value}" aria-label="${label}">
        <h3>${label} <span>${items.length}</span></h3>
        ${items.map(taskCard).join('') || '<p class="pw-hint">Нет задач</p>'}
      </section>`;
    }).join('')}</div>`;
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
          aria-pressed="${day === key}" ${key === dateKey() ? 'aria-current="date"' : ''}>
        ${i + 1}${count ? `<small>${count}</small>` : ''}
      </button>`;
    });
    const agenda = (day ? [day] : [...byDay.keys()]).map(key => `<section class="pw-day">
      <h3>${dateLabel(key, { weekday: 'short', day: 'numeric', month: 'long' })}</h3>
      ${(byDay.get(key) || []).map(item => item.kind === 'event'
        ? `<button type="button" class="pw-entry" data-personal-event="${esc(item.id)}"><span>${esc(timeLabel(item))}</span><strong>${esc(item.title)}</strong></button>`
        : `<button type="button" class="pw-entry" ${taskButton(item)}><span>${otherStates[item.status] || lanes[lane(item.status)]}</span><strong>${esc(item.title)}</strong></button>`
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
      <div class="pw-agenda">${agenda || '<p class="pw-hint">На этот месяц записей нет. Выберите день и добавьте задачу или событие.</p>'}</div>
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
          return `<div class="pw-entry"><span>${date}${info ? ` · ${esc(info)}` : ''}</span><strong>${esc(item.title)}</strong></div>`;
        }).join('') || '<span class="pw-hint">Записей нет</span>'}</div>
      </section>`).join('') || '<p class="pw-hint">Нет сотрудников для показа.</p>'}
    </div>`;
  }

  return { board, calendar, team };
}

const hidden = item => item.relevance === 'not_ours';
const suggested = item => !hidden(item) && item.advice?.method === 'llm' && item.advice.relevance === 'other';
const pending = item => item.advice?.method === 'pending';

function progress(items) {
  const waiting = items.filter(pending).length;
  const failed = items.filter(item => item.advice?.method === 'failed').length;
  const skipped = items.some(item => item.advice?.method === 'disabled');
  const other = items.filter(suggested).length;
  return [
    waiting ? `ИИ проверяет пункты · готово ${items.length - waiting} из ${items.length}` : '',
    other ? `ИИ предлагает скрыть · ${other}` : '',
    failed ? `Осталось без оценки ИИ · ${failed}` : '',
    !waiting && skipped ? 'Локальный ИИ выключен' : '',
    `Скрыто · ${items.filter(hidden).length}`
  ].filter(Boolean).join('  ·  ');
}

function note(item) {
  const advice = item.advice;
  if (advice?.method === 'manual') return hidden(item) ? 'Скрыто вручную' : 'Оставлено вручную';
  if (advice?.method === 'pending') return 'ИИ проверяет';
  if (advice?.method === 'failed') return 'Нет оценки ИИ. Пункт оставлен в плане.';
  if (!advice?.reason) return '';
  const label = advice.method === 'source' ? 'Скрыто по документу'
    : advice.method === 'rules' ? 'Для всех или нашей кафедры'
    : advice.relevance === 'other' ? 'ИИ предлагает скрыть'
    : advice.relevance === 'recommended' ? 'ИИ предлагает оставить' : 'Нужно уточнить';
  return [label, advice.reason, advice.quote ? `«${advice.quote}»` : ''].filter(Boolean).join(' · ');
}

export function mountPlanRelevance(root, { plan, api, esc, notice, reload, view = {} }) {
  const url = `/api/plans/${encodeURIComponent(plan.id)}/relevance`;
  let state = view.state;
  let filter = view.filter;
  let timer;
  let revision = 0;
  let busy = false;
  let failed = false;
  root.open = Boolean(view.open);
  root.innerHTML = `
    <summary>Отбор для кафедры <span role="status" aria-live="polite">Загружаем пункты…</span></summary>
    <div class="plan-relevance-tools">
      <label>Наша кафедра<input type="text" maxlength="500" placeholder="Название кафедры"></label>
      <button type="button" class="secondary-button" data-sort-plan>Разобрать с ИИ</button>
    </div>
    <p class="plans-helper">Скрытые пункты не попадут в рабочий список и календарь. Вернуть их можно в любое время.</p>
    <div class="plan-relevance-filters" role="group" aria-label="Отбор пунктов"></div>
    <div class="plan-relevance-list"></div>`;

  const department = root.querySelector('input');
  const list = root.querySelector('.plan-relevance-list');
  const filters = root.querySelector('.plan-relevance-filters');
  const status = root.querySelector('[role="status"]');
  const sort = root.querySelector('[data-sort-plan]');
  const quick = root.closest('#plan-detail').querySelectorAll('[data-plan-hide]');

  function render() {
    const items = state.items;
    const candidates = items.filter(suggested);
    const groups = {
      active: ['Рабочие', items.filter(item => !hidden(item))],
      candidates: ['Предложено скрыть', candidates],
      hidden: ['Скрытые', items.filter(hidden)]
    };
    filter ||= candidates.length ? 'candidates' : 'active';
    status.textContent = [state.department || 'Кафедра не указана', progress(items)].join(' · ');
    for (const button of quick) button.disabled = false;
    sort.disabled = busy || items.some(pending) || !items.length;
    sort.textContent = items.some(pending) ? 'Идёт разбор…' : 'Разобрать с ИИ';
    if (!root.open) return;
    filters.innerHTML = Object.entries(groups).map(([key, [label, rows]]) =>
      `<button type="button" data-relevance-filter="${key}" aria-pressed="${key === filter}">${label} · ${rows.length}</button>`
    ).join('') + (filter === 'candidates' && candidates.length
      ? `<button type="button" class="secondary-button" data-hide-suggested>Скрыть предложенные · ${candidates.length}</button>` : '');
    const position = list.scrollTop;
    list.innerHTML = groups[filter][1].map(item => `
      <div data-relevance-id="${esc(item.id)}">
        <div><strong>${item.number ? esc(item.number) + ' · ' : ''}${esc(item.title)}</strong>
          ${item.responsible ? `<small>${esc(item.responsible)}</small>` : ''}
          <small>${esc(note(item))}</small>
        </div>
        <div class="plan-relevance-actions">
          ${suggested(item) ? '<button type="button" class="row-button" data-relevance="ours">Для нас</button>' : ''}
          <button type="button" class="row-button" data-relevance="${hidden(item) ? 'ours' : 'not_ours'}">${hidden(item) ? 'Вернуть' : 'Это не для нас'}</button>
        </div>
      </div>`).join('') || '<p class="plans-helper">В этой группе пока нет пунктов.</p>';
    list.scrollTop = view.offset ?? position;
    view.offset = undefined;
  }

  async function request(method = 'GET', input) {
    if (!root.isConnected || busy) return;
    clearTimeout(timer);
    const current = ++revision;
    busy = method !== 'GET';
    if (busy) root.setAttribute('aria-busy', 'true');
    try {
      const result = await api(url, input ? {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input)
      } : {});
      if (current !== revision || !root.isConnected) return;
      failed = false;
      if (!state || method === 'POST') department.value = result.department;
      state = result;
      if (method !== 'GET') {
        const count = (input.changes?.length || 0) - result.stale.length;
        if (result.stale.length) notice(`Сохранено · ${count}. Изменённые пункты пропущены · ${result.stale.length}.`);
        else if (method === 'PATCH') notice(input.changes[0].relevance === 'ours' ? 'Пункты в работе.' : 'Перенесено в «Скрытые».');
        else if (result.items.some(pending)) notice('Отбор запущен. ИИ проверяет пункты по очереди.');
        else if (result.items.some(item => item.advice?.method === 'disabled')) notice('Правила применены. Локальный ИИ выключен.');
        else if (result.items.some(item => item.advice?.method === 'failed')) notice('Для части пунктов не хватило данных. Они остались видимыми.');
        else notice('Отбор завершён. Ручные отметки сохранены.');
        await reload({ open: root.open, filter, state, offset: list.scrollTop, draft: department.value });
        return;
      }
      render();
      if (state.items.some(pending)) timer = setTimeout(() => request(), 1600);
    } catch (error) {
      if (current !== revision || !root.isConnected) return;
      failed = true;
      status.textContent = error.message;
      sort.disabled = false;
      sort.textContent = 'Обновить';
      notice(error.message);
    } finally {
      if (current === revision) {
        busy = false;
        root.removeAttribute('aria-busy');
      }
    }
  }

  function setRelevance(items, relevance) {
    if (!items.length) return request();
    return request('PATCH', { changes: items.map(({ id, revision }) => ({ id, revision, relevance })) });
  }
  root.addEventListener('toggle', () => {
    if (root.open && state && !busy && !failed) render();
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (!state || failed) return request();
    if (button === sort) return request('POST', { department: department.value, generation: state.generation });
    if (button.dataset.relevanceFilter) {
      filter = button.dataset.relevanceFilter;
      list.scrollTop = 0;
      return render();
    }
    if (button.hasAttribute('data-hide-suggested')) return setRelevance(state.items.filter(suggested), 'not_ours');
    const id = button.closest('[data-relevance-id]')?.dataset.relevanceId;
    if (id) return setRelevance(state.items.filter(item => item.id === id), button.dataset.relevance);
  });
  for (const button of quick) {
    button.disabled = !state;
    button.addEventListener('click', () => setRelevance(state?.items.filter(item => item.id === button.dataset.planHide) || [], 'not_ours'));
  }
  sort.disabled = !state;
  if (state) {
    department.value = view.draft ?? state.department;
    render();
    if (state.items.some(pending)) timer = setTimeout(() => request(), 1600);
  } else request();
}

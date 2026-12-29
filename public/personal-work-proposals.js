import { dateLabel } from './personal-work-views.js';

const keyOf = item => `${item.kind}:${item.id}`;
const unambiguous = item => item.candidates.length === 1 && !item.responsibleRaw;

export function proposalQueue({ api, esc, directionLabel, root }) {
  root.innerHTML = `
    <div class="pw-inline"><h2>Назначения по специализации</h2>
      <button class="text-button" id="proposal-refresh" type="button">Обновить</button>
    </div>
    <div role="status"></div><div role="alert"></div>
    <form id="proposal-form" hidden>
      <fieldset>
        <div class="pw-tools">
          <label class="field"><span>Направление</span><select id="proposal-direction"></select></label>
          <label class="pw-check"><input type="checkbox" id="proposal-select-all">Выбрать однозначные</label>
          <button class="primary-button" type="submit" id="proposal-approve" disabled>Подтвердить назначения</button>
        </div>
        <div id="proposal-list"></div>
      </fieldset>
    </form>`;
  const find = selector => root.querySelector(selector);
  const status = find('[role="status"]'), error = find('[role="alert"]');
  const form = find('form'), direction = find('#proposal-direction'), list = find('#proposal-list');
  const all = find('#proposal-select-all'), submit = find('#proposal-approve');
  const count = document.getElementById('proposal-count');
  let rows = [], sequence = 0, saving = false, loading = false, fetchedAt = 0;

  function reset() {
    sequence++;
    saving = loading = false;
    fetchedAt = 0;
    rows = [];
    list.replaceChildren();
    direction.replaceChildren();
    status.textContent = error.textContent = count.textContent = '';
    form.hidden = true;
    find('fieldset').disabled = false;
    find('#proposal-refresh').disabled = false;
  }

  function update() {
    const checked = list.querySelectorAll('[data-proposal-check]:checked').length;
    const ready = list.querySelectorAll('[data-proposal-check][data-ready]');
    const chosen = [...ready].filter(input => input.checked).length;
    all.disabled = !ready.length;
    all.indeterminate = chosen > 0 && chosen < ready.length;
    all.checked = chosen > 0 && chosen === ready.length;
    submit.disabled = !checked;
    submit.textContent = checked ? `Подтвердить назначения · ${checked}` : 'Подтвердить назначения';
  }

  function render() {
    rows = rows.filter(Boolean);
    count.textContent = rows.length ? ` · ${rows.length}` : '';
    form.hidden = !rows.length;
    if (!rows.length && !status.textContent) status.textContent = 'Нет предложений для подтверждения.';
    const active = direction.value;
    const directions = [...new Set(rows.map(item => item.direction))];
    direction.innerHTML = '<option value="">Все направления</option>' + directions.map(code =>
      `<option value="${esc(code)}" ${active === code ? 'selected' : ''}>${esc(directionLabel(code))}</option>`
    ).join('');
    list.innerHTML = rows.map((item, index) => {
      if (direction.value && direction.value !== item.direction) return '';
      const ready = unambiguous(item);
      const source = [item.sourceTitle, item.itemNo && `п. ${item.itemNo}`].filter(Boolean).join(' · ');
      return `<article data-proposal-id="${esc(item.id)}" data-index="${index}">
        <div>
          <label class="pw-check">
            <input type="checkbox" data-proposal-check ${ready ? 'data-ready' : 'disabled'}>
            <strong>${esc(item.title)}</strong>
          </label>
          <div class="pw-proposal-details">
            <span class="pw-hint">${esc(directionLabel(item.direction))} · ${dateLabel(item.dueDate)}</span>
            <button class="text-button" type="button" data-proposal-source>${esc(source || 'Открыть основание')}</button>
            ${item.responsibleRaw ? `<span>В документе указано «${esc(item.responsibleRaw)}»</span>` : ''}
          </div>
        </div>
        ${ready ? `<span class="pw-assignee">${esc(item.candidates[0].displayName)}</span>`
          : `<label class="field"><span>Исполнитель</span><select data-proposal-person>
            <option value="">Выберите сотрудника</option>
            ${item.candidates.map(person => `<option value="${esc(person.id)}">${esc(person.displayName)}</option>`).join('')}
          </select></label>`}
        <div role="alert"></div>
      </article>`;
    }).join('');
    for (const card of list.children) {
      const selection = rows[Number(card.dataset.index)].selection;
      if (!selection) continue;
      const check = card.querySelector('[data-proposal-check]');
      const person = card.querySelector('[data-proposal-person]');
      if (person) {
        person.value = selection.personId;
        check.disabled = !person.value;
      }
      check.checked = !check.disabled && selection.checked;
      card.querySelector('[role="alert"]').textContent = selection.message;
    }
    update();
  }

  async function load({ reuse = false } = {}) {
    if (saving || loading) return;
    if (reuse && Date.now() - fetchedAt < 30_000) {
      if (form.hidden && rows.length) render();
      return;
    }
    const request = ++sequence;
    loading = true;
    fetchedAt = 0;
    status.textContent = 'Подбираем исполнителей…';
    error.textContent = '';
    form.hidden = true;
    try {
      const data = await api('/api/specialty-proposals');
      if (request !== sequence) return;
      rows = data.items;
      fetchedAt = Date.now();
      count.textContent = rows.length ? ` · ${rows.length}` : '';
      status.textContent = rows.length ? '' : 'Нет предложений для подтверждения.';
      if (!root.hidden) render();
    } catch (err) {
      if (request !== sequence) return;
      status.textContent = count.textContent = '';
      error.textContent = err.message;
    } finally {
      if (request === sequence) loading = false;
    }
  }

  find('#proposal-refresh').addEventListener('click', load);
  direction.addEventListener('change', () => {
    // Keep edits on this set of proposals. Only visible rows can be approved.
    for (const card of list.children) {
      rows[Number(card.dataset.index)].selection = {
        checked: card.querySelector('[data-proposal-check]').checked,
        personId: card.querySelector('[data-proposal-person]')?.value,
        message: card.querySelector('[role="alert"]').textContent
      };
    }
    render();
  });
  all.addEventListener('change', () => {
    for (const input of list.querySelectorAll('[data-ready]')) input.checked = all.checked;
    update();
  });
  list.addEventListener('change', event => {
    if (event.target.matches('[data-proposal-person]')) {
      const input = event.target.closest('article').querySelector('[data-proposal-check]');
      input.checked = Boolean(event.target.value);
      input.disabled = !input.checked;
    }
    update();
  });
  list.addEventListener('click', event => {
    const source = event.target.closest('[data-proposal-source]');
    if (!source) return;
    const item = rows[Number(source.closest('article').dataset.index)];
    const open = item.kind === 'assignment' ? window.kafedraOpenDirectiveArchive : window.kafedraOpenPlan;
    if (open) open(item.sourceId);
    else error.textContent = 'Основание ещё загружается. Повторите открытие.';
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || submit.disabled) return;
    const selected = [...list.querySelectorAll('[data-proposal-check]:checked')].map(check => {
      const card = check.closest('article');
      const item = rows[Number(card.dataset.index)];
      const { id, kind, revision } = item;
      const personId = card.querySelector('select')?.value || item.candidates[0].id;
      return { card, request: { id, kind, revision, personId } };
    });
    const current = ++sequence;
    let saved = 0;
    saving = true;
    find('fieldset').disabled = find('#proposal-refresh').disabled = true;
    status.textContent = 'Сохраняем назначения…';
    error.textContent = '';
    try {
      for (let offset = 0; offset < selected.length; offset += 500) {
        const batch = selected.slice(offset, offset + 500);
        const result = await api('/api/specialty-proposals/approve', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ items: batch.map(entry => entry.request) })
        });
        if (current !== sequence) return;
        const answers = new Map(result.items.map(item => [keyOf(item), item]));
        for (const { card, request } of batch) {
          const answer = answers.get(keyOf(request));
          if (answer?.ok) {
            rows[Number(card.dataset.index)] = null;
            card.remove();
            saved++;
          } else card.querySelector('[role="alert"]').textContent = answer?.message || 'Сохранение не подтверждено.';
        }
      }
    } catch (err) {
      if (current === sequence) error.textContent = err.message;
    } finally {
      if (current === sequence) {
        const left = selected.length - saved;
        status.textContent = `Назначено ${saved} из ${selected.length}.${left ? ' Проверьте оставшиеся строки.' : ''}`;
        if (saved) {
          // Keep the unresolved rows and employee choices visible until an explicit reload.
          window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
          const remaining = rows.filter(Boolean);
          count.textContent = remaining.length ? ` · ${remaining.length}` : '';
          if (!list.childElementCount) { rows = remaining; render(); }
        }
        find('fieldset').disabled = find('#proposal-refresh').disabled = saving = false;
        update();
      }
    }
  });
  return { reset, load };
}

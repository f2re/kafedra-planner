import { dateLabel } from './personal-work-views.js';

const keyOf = item => `${item.kind}:${item.id}`;
const unambiguous = item => item.candidates.length === 1 && !item.responsibleRaw;

export function proposalQueue({ api, esc, directionLabel, root }) {
  root.innerHTML = `
    <div class="pw-inline"><h2>Назначения по специализации</h2>
      <button class="text-button" id="proposal-refresh" type="button">Обновить</button>
    </div>
    <div role="status" tabindex="-1"></div><div role="alert" tabindex="-1"></div>
    <form id="proposal-form" hidden>
      <fieldset>
        <div class="pw-tools">
          <label class="field"><select id="proposal-direction" aria-label="Направление"></select></label>
          <label class="pw-check"><input type="checkbox" id="proposal-select-all">Выбрать однозначные</label>
          <button class="primary-button" type="submit" id="proposal-approve" disabled>Подтвердить назначения</button>
        </div>
        <div id="proposal-list"></div>
      </fieldset>
    </form>`;
  const find = selector => root.querySelector(selector);
  const status = find('[role="status"]'), error = find('[role="alert"]');
  const form = find('form'), direction = find('#proposal-direction'), list = find('#proposal-list');
  const all = find('#proposal-select-all'), submit = find('#proposal-approve'), refresh = find('#proposal-refresh');
  const count = document.getElementById('proposal-count');
  let rows = [], sequence = 0, saving = false, loading = false, fetchedAt = 0;

  function busy(value) {
    find('fieldset').disabled = refresh.disabled = value;
    form.setAttribute('aria-busy', String(value));
  }

  function reset() {
    sequence++;
    saving = loading = false;
    fetchedAt = 0;
    rows = [];
    list.replaceChildren();
    direction.replaceChildren();
    status.textContent = error.textContent = count.textContent = '';
    form.hidden = true;
    busy(false);
  }

  function update() {
    const checked = list.querySelectorAll('[data-proposal-check]:checked').length;
    const ready = list.querySelectorAll('[data-proposal-check][data-ready]');
    const chosen = [...ready].filter(input => input.checked).length;
    all.disabled = !ready.length;
    all.closest('label').hidden = !ready.length;
    all.indeterminate = chosen > 0 && chosen < ready.length;
    all.checked = chosen > 0 && chosen === ready.length;
    submit.disabled = !checked;
    submit.textContent = checked ? `Подтвердить назначения · ${checked}` : 'Подтвердить назначения';
  }

  function render() {
    form.hidden = !rows.length;
    const active = direction.value;
    const directions = [...new Set(rows.map(item => item.direction))];
    direction.innerHTML = '<option value="">Все направления</option>' + directions.map(code =>
      `<option value="${esc(code)}" ${active === code ? 'selected' : ''}>${esc(directionLabel(code))}</option>`
    ).join('');
    list.innerHTML = rows.map((item, index) => {
      if (direction.value && direction.value !== item.direction) return '';
      const ready = unambiguous(item);
      const { personId, checked } = item.selection || {};
      const selectable = ready || Boolean(personId);
      const source = [item.sourceTitle, item.itemNo && `п. ${item.itemNo}`].filter(Boolean).join(' · ');
      return `<article data-proposal-id="${esc(item.id)}" data-index="${index}">
        <div>
          <label class="pw-check">
            <input type="checkbox" data-proposal-check ${ready ? 'data-ready' : ''} ${selectable ? '' : 'disabled'}
              ${checked && selectable ? 'checked' : ''} aria-describedby="proposal-person-${index}">
            <strong id="proposal-title-${index}">${esc(item.title)}</strong>
          </label>
          <div class="pw-proposal-details">
            <span class="pw-hint">${esc(directionLabel(item.direction))} · ${dateLabel(item.dueDate)}</span>
            <button class="text-button" type="button" data-proposal-source>${esc(source || 'Открыть основание')}</button>
            ${item.responsibleRaw ? `<span>В документе указано «${esc(item.responsibleRaw)}»</span>` : ''}
          </div>
        </div>
        ${ready ? `<span class="pw-assignee" id="proposal-person-${index}">${esc(item.candidates[0].displayName)}</span>`
          : `<label class="field"><span id="proposal-label-${index}">Исполнитель</span>
            <select data-proposal-person id="proposal-person-${index}" aria-labelledby="proposal-label-${index} proposal-title-${index}">
            <option value="">Выберите сотрудника</option>
            ${item.candidates.map(person => `<option value="${esc(person.id)}" ${person.id === personId ? 'selected' : ''}>${esc(person.displayName)}</option>`).join('')}
          </select></label>`}
        <div role="alert" tabindex="-1">${esc(item.message || '')}</div>
      </article>`;
    }).join('');
    update();
  }

  async function load({ reuse = false } = {}) {
    if (saving || loading) return;
    if (reuse && Date.now() - fetchedAt < 30_000) {
      if (form.hidden && rows.length) render();
      return;
    }
    const request = ++sequence;
    const restoreFocus = document.activeElement === refresh;
    loading = true;
    fetchedAt = 0;
    status.textContent = 'Подбираем исполнителей…';
    error.textContent = '';
    busy(true);
    try {
      const data = await api('/api/specialty-proposals');
      if (request !== sequence) return;
      // Keep an explicit choice only while the source, candidates and their permissions match.
      const prior = new Map(rows.map(item => [keyOf(item), item]));
      let changed = false;
      for (const item of data.items) {
        const old = prior.get(keyOf(item));
        if (!old?.selection) continue;
        if (item.revision && old.revision === item.revision) item.selection = old.selection;
        else if (old.selection.checked || old.selection.personId) changed = true;
      }
      rows = data.items;
      fetchedAt = Date.now();
      count.textContent = rows.length ? ` · ${rows.length}` : '';
      status.textContent = rows.length ? '' : 'Нет предложений для подтверждения.';
      if (changed) status.textContent = 'Часть предложений изменилась. Выберите их заново.';
      if (!root.hidden) render();
      else form.hidden = true;
    } catch (err) {
      if (request !== sequence) return;
      if ([401, 403].includes(err.status)) reset();
      status.textContent = '';
      error.textContent = err.message;
      if (!root.hidden && form.hidden && rows.length) render();
    } finally {
      if (request === sequence) {
        loading = false;
        busy(false);
        if (restoreFocus && document.activeElement === document.body) refresh.focus({ preventScroll: true });
      }
    }
  }

  function remember(input) {
    const card = input.closest('article');
    const item = rows[Number(card.dataset.index)];
    item.selection = { checked: input.checked, personId: card.querySelector('select')?.value };
  }

  refresh.addEventListener('click', load);
  direction.addEventListener('change', () => {
    render();
    if (form.getBoundingClientRect().top < 0) form.scrollIntoView({ block: 'start', behavior: 'instant' });
  });
  all.addEventListener('change', () => {
    for (const input of list.querySelectorAll('[data-ready]')) {
      input.checked = all.checked;
      remember(input);
    }
    update();
  });
  list.addEventListener('change', event => {
    const input = event.target.closest('article').querySelector('[data-proposal-check]');
    if (event.target.matches('[data-proposal-person]')) {
      input.checked = Boolean(event.target.value);
      input.disabled = !input.checked;
    }
    remember(input);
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
    if (saving || loading || submit.disabled) return;
    const selected = [...list.querySelectorAll('[data-proposal-check]:checked')].map(check => {
      const item = rows[Number(check.closest('article').dataset.index)];
      const { id, kind, revision } = item;
      const personId = unambiguous(item) ? item.candidates[0].id : item.selection?.personId;
      return { item, request: { id, kind, revision, personId } };
    });
    const current = ++sequence;
    let saved = 0;
    saving = true;
    busy(true);
    submit.textContent = status.textContent = 'Сохраняем назначения…';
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
        for (const { item, request } of batch) {
          const answer = answers.get(keyOf(request));
          if (answer?.ok) {
            item.saved = true;
            saved++;
          } else item.message = answer?.message || 'Сохранение не подтверждено.';
        }
      }
    } catch (err) {
      if (current !== sequence) return;
      if ([401, 403].includes(err.status)) reset();
      error.textContent = err.message;
    } finally {
      if (current === sequence) {
        const left = selected.length - saved;
        status.textContent = `Назначено ${saved} из ${selected.length}.${left ? ' Проверьте оставшиеся строки.' : ''}`;
        if (saved) {
          window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
          rows = rows.filter(item => !item.saved);
          count.textContent = rows.length ? ` · ${rows.length}` : '';
        }
        saving = false;
        busy(false);
        render();
        if (document.activeElement === document.body && root.getClientRects().length) {
          const failed = list.querySelector('article:has([data-proposal-check]:checked) [role="alert"]:not(:empty)');
          const target = error.textContent ? error : failed || status;
          target.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        }
      }
    }
  });
  return { reset, load };
}

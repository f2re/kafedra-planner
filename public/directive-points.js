const labels = { ours: 'Для нас', not_ours: 'Это не для нас', unimportant: 'Неважно' };
const states = { open: 'Открыто', in_progress: 'В работе', completed: 'Выполнено', cancelled: 'Отменено', submitted: 'Сдано', rework: 'На доработке' };
const hidden = point => ['not_ours', 'unimportant'].includes(point.directive_relevance);

function button(action, label, style = 'quiet-button') {
  return `<button type="button" class="${style}" data-point-action="${action}">${label}</button>`;
}

// A controller lives only as long as the selected archive detail. One response
// updates one suggestion, leaving editors and focus in the other rows alone.
export function mountDirectivePoints(root, item, { api, escape, date, reload, options }) {
  const points = item.assignments || [];
  const path = `/api/directive-archive/${encodeURIComponent(item.id)}/points`;
  const people = new Map((item.people || []).map(person => [person.id, person.displayName]));
  const query = selector => root.querySelector(selector);
  let run;
  let timer;
  let stopped = false;
  const current = () => !stopped && root.isConnected;
  function dispose() {
    stopped = true;
    clearTimeout(timer);
    run?.abort();
  }

  root.innerHTML = `
    <div class="directive-section-title">
      <h3>Поручения <span class="count-pill" data-point-count>0</span></h3>
      <button type="button" class="secondary-button" data-analyze-points hidden>Разобрать пункты с ИИ</button>
    </div>
    <p data-analysis-status role="status"></p>
    <div class="directive-assignment-list" data-active-points></div>
    <details data-hidden-points hidden><summary></summary><div class="directive-assignment-list"></div></details>`;
  const analyze = query('[data-analyze-points]');
  const status = query('[data-analysis-status]');
  const list = query('[data-active-points]');
  const disclosure = query('[data-hidden-points]');
  const hiddenList = disclosure.querySelector('div');
  const summary = disclosure.querySelector('summary');
  const rows = new Map();
  const pending = new Set();
  const offers = new Map();

  if (!points.length) {
    const waiting = item.status === 'active' && ['queued', 'processing', 'extracting'].includes(item.source_processing_status);
    const delay = options.delay || 1500;
    async function refresh(materialized = false) {
      if (!current()) return;
      try {
        await reload({ ...options, reveal: false, delay: Math.min(delay * 2, 12000), materialized });
      } catch {
        if (!current()) return;
        status.textContent = 'Не удалось обновить пункты.';
        list.innerHTML = button('refresh', 'Обновить');
      }
    }
    if (waiting) {
      const progress = item.ocrProgress;
      const total = progress?.totalPages || progress?.total;
      const page = progress?.page || progress?.processed;
      status.textContent = page
        ? `Файл сохранён. Распознаём страницу ${page}${total ? ` из ${total}` : ''}…${progress.failed ? ` С ошибками — ${progress.failed}.` : ''}`
        : 'Файл сохранён. Выделяем поручения…';
      timer = setTimeout(refresh, progress ? Math.min(3000, delay) : delay);
    } else {
      status.textContent = item.source_processing_status === 'failed'
        ? 'Не удалось распознать текст. Откройте исходник или повторите обработку в документах.'
        : options.materialized ? 'Пункты не найдены. Проверьте текст исходника.' : 'В распоряжении пока нет выделенных поручений.';
      if (item.canEdit && item.source_processing_status !== 'failed') {
        list.innerHTML = button('materialize', 'Выделить пункты из исходника', 'secondary-button');
      }
    }
    list.onclick = async event => {
      const action = event.target.closest('[data-point-action]');
      if (!action || action.disabled) return;
      action.disabled = true;
      if (action.dataset.pointAction === 'refresh') return refresh();
      status.textContent = 'Выделяем поручения…';
      try {
        await api(`${path}/materialize`, { method: 'POST' });
        await refresh(true);
      } catch (error) {
        status.textContent = error.message;
        action.disabled = false;
      }
    };
    return dispose;
  }

  function counts() {
    const visible = list.childElementCount;
    query('[data-point-count]').textContent = visible;
    disclosure.hidden = !hiddenList.childElementCount;
    summary.textContent = `Скрытые (${hiddenList.childElementCount})`;
    analyze.hidden = !item.canEdit || (!run && !points.some(point => point.canEdit && !hidden(point)));
  }

  function render(point, row) {
    const isHidden = hidden(point);
    const notes = [
      point.due_date ? `Срок ${date(point.due_date, { short: true })}` : 'Срок не задан',
      point.executorName ? `Ответственный — ${point.executorName}` : 'Ответственный не указан',
      point.controllerName && `Контроль — ${point.controllerName}`,
      point.report_count && `Материалов — ${point.report_count}`,
      point.directive_relevance && states[point.status]
    ].filter(Boolean);
    const actions = [];
    if (point.canEdit) {
      if (isHidden) actions.push(button('restore', 'Вернуть', 'secondary-button'));
      else {
        actions.push(point.directive_relevance === 'ours' ? button('restore', 'Снять отметку') : button('ours', labels.ours));
        actions.push(button('not_ours', labels.not_ours), button('unimportant', labels.unimportant));
      }
    }
    if (!isHidden && point.canControl) actions.push(button('edit', 'Изменить пункт', 'secondary-button'));
    if (point.source_ref?.documentId || item.source_document_id) {
      actions.push(button('fragment', 'Фрагмент в документе', 'quiet-button source-fragment-link-btn'));
    }
    row.innerHTML = `
      <div class="directive-assignment-head">
        <h4>${point.source_item_no ? `${escape(point.source_item_no)}. ` : ''}${escape(point.title)}</h4>
        <span>${labels[point.directive_relevance] || states[point.status] || ''}</span>
      </div>
      ${point.instruction_text && point.instruction_text !== point.title ? `<p>${escape(point.instruction_text)}</p>` : ''}
      <p class="directive-assignment-meta">${escape(notes.join(' · '))}</p>
      <div data-point-suggestion></div>
      <div class="directive-point-actions">${actions.join('')}</div>
      <div data-point-feedback role="status"></div>`;
    const group = isHidden ? hiddenList : list;
    if (!row.parentElement) group.append(row);
    else if (row.parentElement !== group) {
      const next = points.slice(points.indexOf(point) + 1).find(other => rows.get(other.id)?.parentElement === group);
      group.insertBefore(row, next ? rows.get(next.id) : null);
    }
  }

  function edit(point, row) {
    function select(name, label, raw) {
      const value = point[name];
      const unknown = raw && !people.has(value);
      return `<label><span>${label}</span><select name="${name}">
        ${unknown ? `<option selected value="${escape(value)}">${escape(raw)} (из документа)</option>` : ''}
        ${!unknown || value ? '<option value="">Не назначен</option>' : ''}
        ${Array.from(people, ([id, text]) => `<option value="${escape(id)}" ${value === id ? 'selected' : ''}>${escape(text)}</option>`).join('')}
      </select></label>`;
    }
    row.querySelector('.directive-point-actions').hidden = true;
    row.querySelector('[data-point-feedback]').textContent = '';
    row.querySelector('[data-point-feedback]').insertAdjacentHTML('beforebegin', `
      <form class="directive-form" data-point-form>
        <label class="full"><span>Текст пункта</span><textarea name="instructionText" rows="4" required>${escape(point.instruction_text)}</textarea></label>
        ${select('executorPersonId', 'Ответственный', point.executorName)}
        ${select('controllerPersonId', 'Контролирующий', point.controllerName)}
        <label><span>Срок</span><input type="date" name="dueDate" value="${escape(point.due_date)}" ${point.due_date ? 'required' : ''}></label>
        <div class="directive-point-actions full">
          <button class="primary-button" type="submit">Сохранить пункт</button>${button('cancel', 'Отмена')}
        </div>
      </form>`);
    const form = row.querySelector('form');
    form.querySelector('textarea').focus();
    form.onsubmit = event => {
      event.preventDefault();
      const changes = {};
      for (const [key, value] of new FormData(form)) {
        const prior = key === 'dueDate' ? point.due_date : key === 'instructionText' ? point.instruction_text : point[key];
        if (value !== (prior || '')) changes[key] = value || null;
      }
      if (Object.keys(changes).length) save(point, row, changes);
      else closeEditor(row);
    };
  }

  function closeEditor(row) {
    row.querySelector('form')?.remove();
    row.querySelector('.directive-point-actions').hidden = false;
    row.querySelector('[data-point-feedback]').textContent = '';
    row.querySelector('[data-point-action="edit"]')?.focus();
  }

  async function save(point, row, changes) {
    if (pending.has(point.id)) return;
    pending.add(point.id);
    row.setAttribute('data-saving', '');
    const feedback = row.querySelector('[data-point-feedback]');
    feedback.textContent = 'Сохраняем…';
    const controls = row.querySelectorAll('input,select,textarea,button');
    controls.forEach(control => { control.disabled = true; });
    try {
      const result = await api(`${path}/${encodeURIComponent(point.id)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: point.revision, ...changes })
      });
      window.dispatchEvent(new Event('directive-point-changed'));
      if (!current()) return;
      const next = row.nextElementSibling || row.previousElementSibling;
      const offer = offers.get(point.id);
      Object.assign(point, result.point);
      offers.delete(point.id);
      render(point, row);
      if (!hidden(point) && offer && !Object.hasOwn(changes, 'instructionText')) {
        const remaining = { ...offer.suggestion };
        for (const key of Object.keys(changes)) delete remaining[key];
        showOffer(point, remaining, row.querySelector('[data-point-suggestion]'), true);
      }
      counts();
      if (!hidden(point)) row.querySelector('[data-point-feedback]').textContent = 'Сохранено';
      if (document.activeElement === document.body || row.contains(document.activeElement)) {
        (hidden(point) ? next || summary : row).focus();
      }
    } catch (error) {
      feedback.textContent = error.message;
      controls.forEach(control => { control.disabled = false; });
      if (error.status === 409) feedback.insertAdjacentHTML('beforeend', button('refresh', 'Перечитать пункты'));
    } finally {
      pending.delete(point.id);
      row.removeAttribute('data-saving');
    }
  }

  function showOffer(point, suggestion, target, remainingOnly = false) {
    const changes = {};
    const hints = [];
    if (suggestion.relevance && !point.directive_relevance) hints.push(labels[suggestion.relevance]);
    const fields = [];
    for (const [key, name, title] of [['executorPersonId', 'executorName', 'Ответственный'], ['controllerPersonId', 'controllerName', 'Контроль']]) {
      const id = suggestion[key];
      if (!point[key] && people.has(id)) {
        changes[key] = id;
        hints.push(`${title} — ${people.get(id)}` + (point[name] ? ` (в документе «${point[name]}»)` : ''));
        fields.push(key === 'executorPersonId' ? 'ответственного' : 'контролирующего');
      }
    }
    if (!point.due_date && suggestion.dueDate) {
      changes.dueDate = suggestion.dueDate;
      hints.push(`Срок ${date(suggestion.dueDate)}`);
      fields.push('срок');
    }
    const canApply = point.canControl && fields.length;
    if (remainingOnly && !hints.length) return;
    if (hints.length) offers.set(point.id, { changes, suggestion });
    else offers.delete(point.id);
    const source = suggestion.modelStatus === 'used' ? 'Предложение ИИ' : 'Подсказка без ИИ';
    const retry = ['invalid', 'unavailable'].includes(suggestion.modelStatus);
    target.innerHTML = `<strong>${source}</strong>
      <p>${escape(hints.join(' · ') || 'Новых предложений нет')}</p>
      ${suggestion.reason ? `<p>${escape(suggestion.reason)}</p>` : ''}
      ${canApply ? button('apply', `Применить ${fields.join(', ')}`, 'secondary-button') : ''}
      ${retry ? button('retry', 'Повторить разбор пункта') : ''}`;
  }

  async function analyzePoints(batch) {
    if (run) return;
    run = new AbortController();
    const { signal } = run;
    analyze.textContent = 'Остановить';
    root.setAttribute('data-analyzing', '');
    let done = 0;
    let errors = 0;
    let disabled = 0;
    let fallback = 0;
    for (const point of batch) {
      if (signal.aborted || !current()) break;
      status.textContent = `Разбираем пункт ${done + 1} из ${batch.length}…`;
      const row = rows.get(point.id);
      const revision = point.revision;
      const target = row.querySelector('[data-point-suggestion]');
      try {
        if (!hidden(point)) {
          const result = await api(`${path}/${encodeURIComponent(point.id)}/suggest`, { method: 'POST', signal });
          if (signal.aborted || !current()) break;
          if (result.revision !== revision) {
            throw Object.assign(new Error('Пункт изменился.'), { status: 409 });
          }
          if (result.suggestion.modelStatus === 'disabled') disabled++;
          else if (result.suggestion.modelStatus !== 'used') fallback++;
          if (point.revision === revision) showOffer(point, result.suggestion, target);
        }
      } catch (error) {
        if (signal.aborted || !current()) break;
        errors++;
        if (point.revision === revision) {
          offers.delete(point.id);
          const retry = error.status === 409 ? button('refresh', 'Перечитать пункты') : button('retry', 'Повторить разбор пункта');
          target.innerHTML = `${escape(error.message)} ${retry}`;
        }
      }
      done++;
    }
    run = null;
    if (!current()) return;
    root.removeAttribute('data-analyzing');
    analyze.textContent = 'Разобрать пункты с ИИ';
    counts();
    status.textContent = [
      signal.aborted && 'Разбор остановлен.',
      `Обработано ${done} из ${batch.length}.`,
      errors && `Ошибок — ${errors}.`,
      disabled && 'ИИ отключён. Подсказки основаны на тексте и доступной истории.',
      fallback && `Без ответа ИИ — ${fallback}. Доступные подсказки сохранены на экране.`
    ].filter(Boolean).join(' ');
  }

  for (const point of points) {
    const row = document.createElement('article');
    row.className = 'directive-assignment';
    row.dataset.pointId = point.id;
    row.tabIndex = -1;
    rows.set(point.id, row);
    render(point, row);
    row.onclick = event => {
      const action = event.target.closest('[data-point-action]')?.dataset.pointAction;
      if (!action || pending.has(point.id) || !current()) return;
      if (action === 'apply' && row.querySelector('form')) return;
      if (action === 'edit') edit(point, row);
      else if (action === 'fragment') {
        const docId = point.source_ref?.documentId || item.source_document_id;
        if (docId && window.kafedraSourceLinks?.openFragment) {
          const sourceRef = point.source_ref || {
            domainKind: 'directive_point',
            domainId: point.id,
            parentKind: 'directive',
            parentId: item.id,
            parentLabel: item.document_number ? `Распоряжение № ${item.document_number}` : item.title,
            documentId: docId,
            documentTitle: item.title,
            locator: point.evidence?.locator || {},
            rawExcerpt: point.instruction_text || point.title
          };
          window.kafedraSourceLinks.openFragment(sourceRef, {
            title: point.title,
            itemTitle: point.title,
            returnCallback: () => {
              document.querySelector('#ux-inspector-close')?.click();
              row.focus?.({ preventScroll: true });
            }
          });
        }
      }
      else if (action === 'cancel') closeEditor(row);
      else if (action === 'retry') analyzePoints([point]);
      else if (action === 'refresh') reload().catch(error => { row.querySelector('[data-point-feedback]').textContent = error.message; });
      else if (action === 'apply') {
        if (offers.has(point.id)) save(point, row, offers.get(point.id).changes);
      } else if (action === 'restore' || Object.hasOwn(labels, action)) {
        save(point, row, { relevance: action === 'restore' ? null : action });
      }
    };
  }
  counts();
  if (options.analyze && analyze.hidden) {
    status.textContent = list.childElementCount ? 'Разбор доступен редактору распоряжения.' : 'Все пункты скрыты.';
  }
  analyze.onclick = () => {
    if (run) return run.abort();
    const batch = points.filter(point => point.canEdit && !hidden(point));
    const start = batch.findIndex(point => point.id === options.pointId);
    if (start > 0) batch.unshift(...batch.splice(start, 1));
    return analyzePoints(batch);
  };
  return dispose;
}

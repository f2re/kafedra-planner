const pageSize = 24;
const needsReview = row => row.text === row.original && (row.suspicious || row.suggestion);

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function locator(row) {
  return [row.page && `Стр. ${row.page}`, `Строка ${row.line}`].filter(Boolean).join(' · ');
}

function recognized(row) {
  const text = node('div', null, 'ocr-text');
  let cursor = 0;
  for (const [start, end] of row.marks) {
    text.append(row.original.slice(cursor, start), node('mark', row.original.slice(start, end)));
    cursor = end;
  }
  text.append(row.original.slice(cursor));
  return text;
}

function action(label, handler, kind = 'quiet-button') {
  const button = node('button', label, kind);
  button.type = 'button';
  button.onclick = handler;
  return button;
}

function historyEntry(item) {
  const entry = node('li');
  const time = new Date(item.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  entry.append(node('small', `${locator(item)} · ${item.author} · ${time}${item.applicable ? '' : ' · прежнее распознавание'}`),
    node('div', item.before || 'Пустая строка'), node('strong', item.text || 'Пустая строка'));
  return entry;
}

async function openCorrections(trigger) {
  if (document.querySelector('#ocr-editor[open]')) return;
  const id = trigger.dataset.correctOcr;
  const url = `/api/documents/${encodeURIComponent(id)}/ocr-corrections`;
  const dialog = node('dialog');
  dialog.id = 'ocr-editor';
  dialog.setAttribute('aria-labelledby', 'ocr-heading');
  dialog.innerHTML = `
    <header>
      <div><h2 id="ocr-heading">Текст документа</h2><small data-title></small></div>
      <a target="_blank" rel="noopener">Исходник</a>
      <button class="secondary-button" type="button" data-close autofocus>Закрыть</button>
    </header>
    <div class="ocr-filters" hidden>
      <select aria-label="Какие строки показать" data-filter>
        <option value="review">На проверку</option><option value="all">Все строки</option>
        <option value="changed">Исправленные</option>
      </select>
      <input type="search" aria-label="Поиск по тексту" placeholder="Найти слово">
      <button type="button" class="secondary-button" data-check hidden>Проверить с ИИ</button>
    </div>
    <div class="ocr-progress" role="status">Читаем документ…</div>
    <div class="ocr-scroll">
      <div data-rows></div>
      <details data-history hidden><summary>Последние правки</summary><ol></ol></details>
    </div>
    <footer hidden>
      <button class="quiet-button" type="button" data-prev>Назад</button>
      <span></span>
      <button class="quiet-button" type="button" data-next>Далее</button>
    </footer>`;
  document.body.append(dialog);
  const get = selector => dialog.querySelector(selector);
  const status = get('[role=status]');
  const list = get('[data-rows]');
  const close = get('[data-close]');
  const check = get('[data-check]');
  const query = get('input');
  const filter = get('select');
  get('a').href = `/api/documents/${encodeURIComponent(id)}/content?variant=original`;
  const session = new AbortController();
  let data;
  let model;
  let pendingCheck;
  let edit;
  let saving = false;
  let page = 0;
  let pages = 0;

  async function api(method, path = '', values = {}, signal = session.signal) {
    const response = await fetch(url + path, {
      method, signal, headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify({ versionId: data.versionId, revision: data.revision, ...values })
    });
    const result = await response.json();
    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) {
        stopChecking();
        status.textContent = result.error?.message || 'Документ недоступен.';
        get('.ocr-filters').hidden = get('.ocr-scroll').hidden = get('footer').hidden = true;
        list.replaceChildren();
        get('ol').replaceChildren();
        get('[data-title]').textContent = '';
        get('a').hidden = true;
      }
      throw Object.assign(new Error(result.error?.message || 'Не удалось прочитать документ.'), { status: response.status });
    }
    return result;
  }

  function dismiss() {
    if (saving) return;
    if (!get('.ocr-scroll').hidden && edit && edit.input.value !== edit.row.text) {
      status.replaceChildren('Есть несохранённая правка. ', action('Закрыть без сохранения', () => dialog.close()));
      edit.input.focus();
      return;
    }
    dialog.close();
  }
  close.onclick = dismiss;
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  dialog.onclose = () => {
    session.abort();
    model?.abort();
    dialog.remove();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  window.addEventListener('kafedra-auth-changed', () => dialog.close(), { signal: session.signal });
  dialog.showModal();

  function history() {
    get('[data-history]').hidden = !data.history.length;
    get('ol').replaceChildren(...data.history.map(historyEntry));
  }

  function renderRow(row, target) {
    const article = target || node('article');
    article.dataset.ocrLine = row.line;
    article.tabIndex = -1;
    const changed = row.text !== row.original;
    const heading = node('small', locator(row) + (changed ? ' · Исправлено' : row.suspicious ? ' · Сверьте с исходником' : ''));
    article.replaceChildren(heading);
    if (changed) {
      const original = node('details');
      original.append(node('summary', 'До правки'), recognized(row));
      article.append(node('div', row.text || 'Пустая строка', 'ocr-text'), original);
    } else {
      article.append(recognized(row));
    }
    const actions = node('div', null, 'ocr-actions');
    if (row.suggestion && !changed) {
      const proposal = node('div', null, 'ocr-proposal');
      proposal.append(node('small', row.fromModel ? 'Предложение ИИ' : 'Возможное исправление'),
        node('div', row.suggestion, 'ocr-text'));
      article.append(proposal);
      actions.append(action('Принять', () => save(row, article, row.suggestion), 'primary-button'));
    }
    if (data.canEdit) {
      actions.append(action('Изменить', () => startEdit(row, article), 'secondary-button'));
      if (changed) actions.append(action('Вернуть исходное', () => save(row, article, row.original)));
      article.append(actions);
    }
    return article;
  }

  function rows() {
    const term = query.value.trim().toLowerCase();
    const visible = data.rows.filter(row => {
      if (filter.value === 'review' && !needsReview(row)) return false;
      if (filter.value === 'changed' && row.text === row.original) return false;
      return !term || row.text.toLowerCase().includes(term) || row.original.toLowerCase().includes(term);
    });
    filter.options[0].textContent = `На проверку · ${data.rows.filter(needsReview).length}`;
    filter.options[1].textContent = `Все строки · ${data.rows.length}`;
    filter.options[2].textContent = `Исправленные · ${data.rows.filter(r => r.text !== r.original).length}`;
    pages = Math.ceil(visible.length / pageSize);
    page = Math.max(0, Math.min(page, pages - 1));
    get('footer').hidden = pages < 2;
    get('footer span').textContent = `${page + 1} из ${pages}`;
    get('[data-prev]').disabled = page === 0;
    get('[data-next]').disabled = page + 1 >= pages;
    list.replaceChildren(...visible.slice(page * pageSize, (page + 1) * pageSize).map(row => renderRow(row)));
    if (!visible.length) list.append(node('p', 'В этой выборке нет строк.'));
    get('.ocr-scroll').scrollTop = 0;
  }

  function lock(locked) {
    filter.disabled = query.disabled = check.disabled = locked;
    for (const button of dialog.querySelectorAll('article button, footer button')) button.disabled = locked;
    if (!locked) {
      get('[data-prev]').disabled = page === 0;
      get('[data-next]').disabled = page + 1 >= pages;
    }
  }

  function startEdit(row, article) {
    if (saving || edit) return;
    stopChecking(true);
    lock(true);
    status.textContent = 'Правка сохранится отдельно от исходника.';
    const input = node('textarea');
    input.rows = 3;
    input.maxLength = 128000;
    input.setAttribute('aria-label', `Исправление строки ${row.line}`);
    input.value = row.text;
    edit = { row, input };
    const buttons = get(`[data-ocr-line="${row.line}"] .ocr-actions`);
    buttons.replaceChildren(action('Сохранить', () => save(row, article, input.value), 'primary-button'),
      action('Отмена', () => {
        edit = null;
        lock(false);
        renderRow(row, article).focus();
        status.textContent = '';
        resumeChecking();
      }));
    buttons.before(input);
    input.focus();
  }

  async function save(row, article, text) {
    if (saving) return;
    stopChecking(true);
    saving = close.disabled = true;
    lock(true);
    if (edit) edit.input.disabled = true;
    status.textContent = 'Сохраняем…';
    try {
      const saved = await api('PATCH', '', { line: row.line, text });
      data.revision = saved.revision;
      data.history = saved.history;
      row.text = saved.text;
      row.suggestion = null;
      edit = null;
      if (trigger.dataset.ocrVersion) trigger.nextElementSibling?.dispatchEvent(new Event('ocr-corrected'));
      history();
      const scroll = get('.ocr-scroll');
      const offset = scroll.scrollTop;
      if ((filter.value === 'review' && !data.rows.some(needsReview)) ||
          (filter.value === 'changed' && data.rows.every(r => r.text === r.original))) {
        filter.value = 'all';
        page = Math.floor(data.rows.indexOf(row) / pageSize);
      }
      rows();
      scroll.scrollTop = offset;
      (get(`[data-ocr-line="${row.line}"]`) || filter).focus({ preventScroll: true });
      status.textContent = row.text === row.original ? 'Исходный текст восстановлен.' : 'Исправление сохранено.';
      if (saved.analysisDelayed) status.textContent += ' Не удалось поставить обновление разбора ИИ в очередь.';
      else resumeChecking();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      saving = close.disabled = false;
      if (edit) {
        edit.input.disabled = false;
        article.querySelectorAll('button').forEach(button => { button.disabled = false; });
      } else lock(false);
    }
  }

  function stopChecking(pause = false) {
    if (!pause) pendingCheck = null;
    model?.abort();
    model = null;
    check.textContent = 'Проверить с ИИ';
  }

  function resumeChecking() {
    if (!pendingCheck || session.signal.aborted) return;
    const { candidates, manual, start } = pendingCheck;
    pendingCheck = null;
    const remaining = candidates.slice(start).filter(row => row.text === row.original);
    if (remaining.length) checkText(remaining, manual);
  }

  async function checkText(candidates, manual) {
    if (model) {
      stopChecking();
      status.textContent = 'Проверка остановлена. Готовые подсказки остались на экране.';
      return;
    }
    const controller = new AbortController();
    model = controller;
    check.textContent = 'Остановить';
    let failures = 0;
    let unavailable = 0;
    for (let i = 0; i < candidates.length; i += 4) {
      pendingCheck = { candidates, manual, start: i };
      const batch = candidates.slice(i, i + 4);
      status.textContent = `Проверяем строки ${i + 1}–${i + batch.length} из ${candidates.length}…`;
      try {
        const result = await api('POST', '/suggest', { lines: batch.map(row => row.line), manual }, controller.signal);
        if (controller.signal.aborted || result.revision !== data.revision) return;
        if (!['used', 'empty'].includes(result.modelStatus)) failures++;
        for (const suggestion of result.suggestions) {
          const row = batch.find(item => item.line === suggestion.line);
          if (!suggestion.text || !row) continue;
          row.suggestion = suggestion.text;
          row.fromModel = suggestion.fromModel;
          const article = get(`[data-ocr-line="${row.line}"]`);
          if (article) renderRow(row, article);
        }
        unavailable = result.modelStatus === 'unavailable' ? unavailable + 1 : 0;
        if (result.modelStatus === 'disabled' || unavailable >= 2) break;
      } catch (error) {
        if (controller.signal.aborted) return;
        if ([401, 403, 404, 409].includes(error.status)) {
          stopChecking();
          status.textContent = error.message;
          return;
        }
        failures++;
      }
    }
    stopChecking();
    filter.options[0].textContent = `На проверку · ${data.rows.filter(needsReview).length}`;
    status.textContent = failures ? 'ИИ ответил не на все запросы. Проверьте подсвеченные слова.' :
      'Проверка завершена. Изменения вносятся только после вашего подтверждения.';
  }

  try {
    data = await api('GET');
    if (session.signal.aborted) return;
    if (trigger.dataset.ocrVersion && data.versionId !== trigger.dataset.ocrVersion) {
      status.textContent = 'Версия изменилась. Откройте карточку заново.';
      return;
    }
    get('[data-title]').textContent = `${data.title} · версия ${data.versionNo}`;
    get('.ocr-filters').hidden = false;
    const suspect = data.rows.filter(needsReview);
    filter.value = suspect.length ? 'review' : 'all';
    query.oninput = filter.onchange = () => { page = 0; rows(); };
    get('[data-prev]').onclick = () => { page--; rows(); };
    get('[data-next]').onclick = () => { page++; rows(); };
    check.hidden = !data.modelReady;
    check.onclick = () => {
      if (!model) {
        filter.value = 'all';
        query.value = '';
        page = 0;
        rows();
      }
      checkText(data.rows.filter(row => row.text === row.original), true);
    };
    history();
    rows();
    status.textContent = !data.canEdit ? 'Только для чтения.' : !data.modelReady ?
      'ИИ отключён. Подозрительные слова выделены для проверки.' : 'Можно исправить любую строку.';
    if (data.modelReady && suspect.length) checkText(suspect, false);
  } catch (error) {
    if (!session.signal.aborted) status.textContent = error.message;
  }
}

document.addEventListener('click', event => {
  const trigger = event.target.closest('[data-correct-ocr]');
  if (!trigger) return;
  event.preventDefault();
  openCorrections(trigger);
});

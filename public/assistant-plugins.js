// Only the title and instruction are saved. Samples and answers stay in this sheet.
const freshId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

export function createAssistantPlugins(container, fetchAssistant) {
  container.innerHTML = `
    <div id="plugin-picker" class="plugin-picker">
      <label>Плагин<select id="plugin-list"></select></label>
      <button type="button" class="secondary-button" id="plugin-new">Новый</button>
    </div>
    <div id="plugin-feedback" class="plugin-actions">
      <span id="plugin-status" role="status"></span>
      <button type="button" class="quiet-button" id="plugin-cancel">Остановить</button>
      <button type="button" class="secondary-button" id="plugin-reload">Обновить список</button>
    </div>
    <div id="plugin-summary">
      <p></p>
      <div class="plugin-actions">
        <button type="button" class="secondary-button" id="plugin-edit">Доработать</button>
        <button type="button" class="quiet-button" id="plugin-delete">Удалить</button>
      </div>
    </div>
    <div id="plugin-editor">
      <label><span id="plugin-question"></span>
        <textarea id="plugin-request" maxlength="1500" rows="3"></textarea>
      </label>
      <div class="plugin-actions">
        <button type="button" class="primary-button" id="plugin-suggest">Предложить</button>
        <button type="button" class="quiet-button" id="plugin-manual">Заполнить вручную</button>
      </div>
      <div id="plugin-fields">
        <label>Название<input id="plugin-title" maxlength="80" autocomplete="off"></label>
        <label>Инструкция<textarea id="plugin-instruction" maxlength="2000" rows="4"></textarea></label>
        <div class="plugin-actions">
          <button type="button" class="secondary-button" id="plugin-save">Сохранить</button>
          <button type="button" class="quiet-button" id="plugin-copy">Сохранить копию</button>
        </div>
      </div>
      <button type="button" class="quiet-button" id="plugin-discard">Отменить изменения</button>
    </div>
    <div id="plugin-test">
      <label>Текст для обработки<textarea id="plugin-text" maxlength="12000" rows="4"></textarea></label>
      <div class="plugin-actions">
        <button type="button" class="primary-button" id="plugin-run">Выполнить</button>
        <span>В библиотеку попадут только название и инструкция.</span>
      </div>
      <div id="plugin-output" role="region" tabindex="-1" aria-label="Ответ модели"></div>
    </div>`;

  const get = name => container.querySelector('#plugin-' + name);
  const show = (name, visible) => get(name).hidden = !visible;
  const list = get('list'), request = get('request'), title = get('title');
  const instruction = get('instruction'), text = get('text'), output = get('output');
  const status = get('status');
  let plugins = [], active, editing, pending, loaded = false, copyId;

  function controls() {
    for (const control of container.querySelectorAll('button,textarea,input,select')) {
      if (control !== get('cancel')) control.disabled = Boolean(pending);
    }
    list.disabled ||= editing || !plugins.length;
    get('new').disabled ||= editing;
    get('suggest').disabled ||= !request.value.trim();
    get('save').disabled ||= !title.value.trim() || !instruction.value.trim();
    get('copy').disabled ||= get('save').disabled;
    get('run').disabled ||= !instruction.value.trim() || !text.value.trim();
    show('cancel', pending?.inference);
    show('feedback', Boolean(status.textContent));
  }

  function editor(enabled, fields) {
    editing = enabled;
    show('picker', !enabled);
    show('summary', !enabled);
    request.rows = fields ? 2 : 3;
    request.placeholder = fields ? 'Например, добавь даты из исходного текста' : 'Например, выдели из письма сроки и ответственных с точными цитатами';
    show('editor', enabled);
    show('fields', fields);
    show('manual', !fields);
    show('copy', active.revision > 0);
    show('discard', fields || plugins.length);
    show('test', fields || !enabled);
    get('question').textContent = fields ? 'Что изменить?' : 'Что должен делать плагин?';
    get('suggest').className = fields ? 'secondary-button' : 'primary-button';
    controls();
  }

  function select(plugin, edit = false) {
    copyId = freshId();
    active = plugin || { id: freshId(), revision: 0, title: '', instruction: '' };
    list.replaceChildren(...plugins.map(item => new Option(item.title, item.id)));
    if (!plugin) list.prepend(new Option('Новый плагин', active.id));
    list.value = active.id;
    title.value = active.title;
    instruction.value = active.instruction;
    get('summary').querySelector('p').textContent = active.instruction;
    request.value = '';
    status.textContent = '';
    output.textContent = '';
    show('reload', false);
    editor(edit || !plugin, Boolean(plugin));
  }

  function cancel() {
    if (!pending) return;
    pending.controller.abort();
    if (!pending.inference) loaded = false;
    status.textContent = pending.inference ? 'Запрос остановлен.' : 'Обновите список, чтобы проверить изменения.';
    pending = null;
    show('reload', !loaded);
    controls();
  }

  async function perform(action, method, body, progress, accept) {
    if (pending) return;
    const controller = new AbortController();
    pending = { controller, inference: Boolean(action) };
    status.textContent = progress;
    controls();
    get('feedback').scrollIntoView({ block: 'nearest' });
    show('reload', false);
    try {
      const response = await fetchAssistant('/api/assistant/plugins' + action, {
        method, signal: controller.signal, headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body)
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (response.status === 401 || result.error?.code === 'assistant_account_changed') return reset();
      if (!response.ok) {
        status.textContent = result.error?.message || 'Не удалось выполнить запрос.';
        show('reload', response.status === 409 && !action);
        return;
      }
      if (!action) {
        if (!Array.isArray(result.plugins)) throw new Error();
        loaded = true;
        plugins = result.plugins;
      }
      status.textContent = '';
      pending = null;
      accept(result);
    } catch {
      if (controller.signal.aborted) return;
      status.textContent = 'Нет связи с сервером. Повторите запрос.';
      show('reload', !action);
    } finally {
      if (!controller.signal.aborted) {
        pending = null;
        controls();
        if (status.textContent) get('feedback').scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function reload() {
    return perform('', 'GET', null, 'Загружаем плагины…', () => {
      select(plugins.find(item => item.id === active?.id) || plugins[0]);
      (editing ? request : text).focus();
    });
  }

  function save(copy) {
    const { id, revision } = copy ? { id: copyId, revision: 0 } : active;
    perform('', 'POST', { id, revision, title: title.value, instruction: instruction.value },
      'Сохраняем…', () => {
        select(plugins.find(item => item.id === id));
        status.textContent = 'Плагин сохранён.';
        text.focus();
      });
  }

  function reset() {
    cancel();
    loaded = false;
    plugins = [];
    text.value = '';
    select(null);
  }

  list.addEventListener('change', () => select(plugins.find(item => item.id === list.value)));
  container.addEventListener('input', event => {
    if ([instruction, text].includes(event.target)) output.textContent = '';
    controls();
  });
  get('new').onclick = () => { select(null); request.focus(); };
  get('edit').onclick = () => { select(active, true); request.focus(); };
  get('manual').onclick = () => { editor(true, true); title.focus(); };
  get('discard').onclick = () => { select(active.revision ? active : plugins[0]); (editing ? request : text).focus(); };
  get('cancel').onclick = () => { cancel(); (editing ? request : text).focus(); };
  get('reload').onclick = reload;
  get('suggest').onclick = () => {
    const base = instruction.value.trim() ? { title: title.value.trim() || 'Новый плагин', instruction: instruction.value } : undefined;
    perform('/draft', 'POST', { request: request.value, base }, 'Готовим черновик…', ({ draft }) => {
      if (!draft?.title || !draft?.instruction) throw new Error();
      title.value = draft.title;
      instruction.value = draft.instruction;
      request.value = '';
      output.textContent = '';
      editor(true, true);
      status.textContent = 'Черновик можно проверить до сохранения.';
      title.focus();
    });
  };
  get('save').onclick = () => save(false);
  get('copy').onclick = () => save(true);
  get('delete').onclick = () => {
    if (!window.confirm(`Удалить плагин «${active.title}»?`)) return;
    perform('', 'DELETE', { id: active.id, revision: active.revision }, 'Удаляем…', () => {
      select(plugins[0]);
      status.textContent = 'Плагин удалён.';
      (editing ? request : list).focus();
    });
  };
  get('run').onclick = () => {
    output.textContent = '';
    perform('/run', 'POST', { instruction: instruction.value, text: text.value }, 'Обрабатываем текст…', ({ reply }) => {
      if (typeof reply !== 'string' || !reply.trim()) throw new Error();
      output.textContent = reply;
      output.focus();
    });
  };
  reset();
  return {
    open() {
      if (!loaded) return reload();
      (editing ? request : text).focus();
    },
    close: cancel, reset
  };
}

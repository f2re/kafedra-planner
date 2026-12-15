// Source is always text here. Only an explicit run sends the example to the server.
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
      <p id="plugin-description"></p>
      <details id="plugin-source">
        <summary>Код программы</summary>
        <pre></pre>
      </details>
      <div class="plugin-actions">
        <button type="button" class="secondary-button" id="plugin-edit">Доработать</button>
        <button type="button" class="quiet-button" id="plugin-delete">Удалить</button>
      </div>
    </div>
    <div id="plugin-editor">
      <div id="plugin-type">
        <label>Тип плагина
          <select id="plugin-kind" aria-describedby="plugin-kind-hint">
            <option value="javascript">Программа</option>
            <option value="prompt">Команда ИИ</option>
          </select>
        </label>
        <span id="plugin-kind-hint"></span>
      </div>
      <label><span id="plugin-question"></span>
        <textarea id="plugin-request" maxlength="1500" rows="3"></textarea>
      </label>
      <div class="plugin-actions">
        <button type="button" class="primary-button" id="plugin-suggest">Предложить</button>
        <button type="button" class="quiet-button" id="plugin-manual">Заполнить вручную</button>
      </div>
      <div id="plugin-fields">
        <label>Название<input id="plugin-title" maxlength="80" autocomplete="off"></label>
        <div id="plugin-code-field">
          <label>Код программы<textarea id="plugin-code" rows="4" maxlength="8000"
            spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="plugin-code-hint"
            placeholder="return text.trim().length;"></textarea></label>
          <span id="plugin-code-hint">Тело функции run(text) на JavaScript. Верните результат через return.</span>
        </div>
        <label id="plugin-instruction-field">Инструкция<textarea id="plugin-instruction" maxlength="2000" rows="4"></textarea></label>
        <div class="plugin-actions">
          <button type="button" class="secondary-button" id="plugin-save">Сохранить</button>
          <button type="button" class="quiet-button" id="plugin-copy">Сохранить копию</button>
        </div>
      </div>
      <button type="button" class="quiet-button" id="plugin-discard">Отменить изменения</button>
    </div>
    <div id="plugin-test">
      <label>Текст для обработки<textarea id="plugin-text" maxlength="12000" rows="4" aria-describedby="plugin-run-hint"></textarea></label>
      <div class="plugin-actions">
        <button type="button" class="primary-button" id="plugin-run">Выполнить</button>
        <span id="plugin-run-hint"></span>
      </div>
      <div id="plugin-output" role="region" tabindex="-1" aria-label="Ответ модели"></div>
    </div>`;

  const get = name => container.querySelector('#plugin-' + name);
  const show = (name, visible) => get(name).hidden = !visible;
  const list = get('list'), request = get('request'), title = get('title');
  const kind = get('kind'), code = get('code');
  const instruction = get('instruction'), text = get('text'), output = get('output');
  const status = get('status');
  let plugins = [], active, editing, pending, loaded = false, copyId;
  let aiBlocked = false, aiUnavailable = false;

  const isProgram = () => kind.value === 'javascript';
  const source = () => isProgram() ? code : instruction;
  const definition = () => isProgram() ? { code: code.value } : { instruction: instruction.value };

  function controls() {
    for (const control of container.querySelectorAll('button,textarea,input,select')) {
      if (control !== get('cancel')) control.disabled = Boolean(pending);
    }
    list.disabled ||= editing || !plugins.length;
    get('new').disabled ||= editing;
    get('suggest').disabled ||= aiBlocked || !request.value.trim();
    get('save').disabled ||= !title.value.trim() || !source().value.trim();
    get('copy').disabled ||= get('save').disabled;
    get('run').disabled ||= !source().value.trim() || (!isProgram() && (aiBlocked || !text.value.trim()));
    show('cancel', pending?.cancellable);
    show('feedback', Boolean(status.textContent));
  }

  function updateSuggestions() {
    const program = isProgram();
    const fields = !get('fields').hidden;
    get('kind-hint').textContent = program
      ? (aiUnavailable
        ? 'Введите код вручную и запустите без ИИ. У программы нет доступа к файлам и сети.'
        : 'ИИ напишет код. Программа работает без модели, доступа к файлам и сети.')
      : (aiUnavailable
        ? 'Для запуска команды подключите локальную модель в настройках ассистента.'
        : 'Локальная модель будет обрабатывать текст по инструкции при каждом запуске.');
    get('run-hint').textContent = program
      ? 'Текст необязателен. Программа получает только его и работает без ИИ.'
      : (aiBlocked ? get('kind-hint').textContent : 'Текст получит локальная модель. Пример и ответ в библиотеку не попадут.');
    get('manual').className = aiUnavailable ? 'primary-button' : 'quiet-button';
    get('suggest').className = fields || aiUnavailable ? 'secondary-button' : 'primary-button';
    request.placeholder = aiBlocked
      ? 'Для подсказок включите локальную модель в настройках ассистента.'
      : program
        ? (fields ? 'Например, добавь подсчёт слов' : 'Например, найди повторяющиеся строки и посчитай, сколько раз они встречаются')
        : (fields ? 'Например, добавь даты из исходного текста' : 'Например, выдели из письма сроки и ответственных с точными цитатами');
    controls();
  }

  function editor(enabled, fields) {
    editing = enabled;
    const program = isProgram();
    show('picker', !enabled);
    show('summary', !enabled);
    show('source', program);
    show('type', !fields);
    show('code-field', program);
    show('instruction-field', !program);
    output.setAttribute('aria-label', program ? 'Результат программы' : 'Ответ модели');
    request.rows = fields ? 2 : 3;
    show('editor', enabled);
    show('fields', fields);
    show('manual', !fields);
    show('copy', active.revision > 0);
    show('discard', fields || plugins.length);
    show('test', fields || !enabled);
    get('question').textContent = fields ? 'Что изменить?' : 'Что должен делать плагин?';
    updateSuggestions();
  }

  function select(plugin, edit = false) {
    copyId = freshId();
    active = plugin || { id: freshId(), revision: 0, title: '', code: '' };
    list.replaceChildren(...plugins.map(item => new Option(item.title, item.id)));
    if (!plugin) list.prepend(new Option('Новый плагин', active.id));
    list.value = active.id;
    kind.value = typeof active.code === 'string' ? 'javascript' : 'prompt';
    title.value = active.title;
    instruction.value = active.instruction || '';
    code.value = active.code || '';
    get('description').textContent = isProgram() ? 'Программа на JavaScript без доступа к файлам и сети.' : instruction.value;
    get('source').open = false;
    get('source').querySelector('pre').textContent = code.value;
    request.value = '';
    status.textContent = '';
    output.textContent = '';
    show('reload', false);
    editor(edit || !plugin, Boolean(plugin));
  }

  function cancel() {
    if (!pending) return;
    pending.controller.abort();
    if (!pending.cancellable) loaded = false;
    status.textContent = pending.cancellable ? 'Запрос остановлен.' : 'Обновите список, чтобы проверить изменения.';
    pending = null;
    show('reload', !loaded);
    controls();
  }

  async function perform(action, method, body, progress, accept) {
    if (pending) return;
    const controller = new AbortController();
    pending = { controller, cancellable: Boolean(action) };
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
        if (action === '/run' && isProgram()) {
          status.textContent += editing ? ' Исправьте код или опишите, что изменить.' : ' Исправить код можно через «Доработать».';
        }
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
    perform('', 'POST', { id, revision, title: title.value, ...definition() },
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
  kind.addEventListener('change', () => {
    status.textContent = '';
    editor(true, false);
  });
  container.addEventListener('input', event => {
    if ([instruction, code, text].includes(event.target)) output.textContent = '';
    controls();
  });
  get('new').onclick = () => { select(null); request.focus(); };
  get('edit').onclick = () => { select(active, true); request.focus(); };
  get('manual').onclick = () => { editor(true, true); title.focus(); };
  get('discard').onclick = () => { select(active.revision ? active : plugins[0]); (editing ? request : text).focus(); };
  get('cancel').onclick = () => { cancel(); (editing ? request : text).focus(); };
  get('reload').onclick = reload;
  get('suggest').onclick = () => {
    const base = source().value.trim() ? { title: title.value.trim() || 'Новый плагин', ...definition() } : undefined;
    const body = { request: request.value, base };
    if (isProgram()) body.kind = 'javascript';
    perform('/draft', 'POST', body, 'Готовим черновик…', ({ draft }) => {
      const content = isProgram() ? draft?.code : draft?.instruction;
      if (!draft?.title || typeof content !== 'string' || !content.trim()) throw new Error();
      title.value = draft.title;
      source().value = content;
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
    const progress = isProgram() ? 'Выполняем программу…' : 'Обрабатываем текст…';
    perform('/run', 'POST', { ...definition(), text: text.value }, progress, ({ reply }) => {
      if (typeof reply !== 'string') throw new Error();
      output.textContent = reply.trim() ? reply : 'Пустой результат.';
      output.focus();
    });
  };
  reset();
  return {
    updateStatus(data) {
      aiBlocked = !data.enabled || data.local === false;
      aiUnavailable = aiBlocked || !['ready', 'model_not_in_list'].includes(data.status);
      updateSuggestions();
    },
    open() {
      if (!loaded) return reload();
      (editing ? request : text).focus();
    },
    close: cancel, reset
  };
}

// Only the open page owns the conversation. Never use the tools' drafts or history.
export function createAssistantChat(container, fetchAssistant) {
  container.innerHTML = `
    <div class="assistant-chat-heading">
      <p>Модель видит только переписку. После перезагрузки страницы чат очистится.</p>
      <button id="assistant-chat-new" type="button" class="quiet-button">Новый чат</button>
    </div>
    <div id="assistant-chat-log" role="log" aria-label="Переписка" tabindex="0"></div>
    <div id="assistant-chat-status" role="status"></div>
    <form class="assistant-chat-form">
      <label for="assistant-chat-input">Сообщение</label>
      <textarea id="assistant-chat-input" rows="3" maxlength="4000" autocomplete="off"
        placeholder="Напишите сообщение" aria-describedby="assistant-chat-hint"></textarea>
      <div class="assistant-chat-actions">
        <span id="assistant-chat-hint">Shift + Enter для новой строки</span>
        <button id="assistant-chat-stop" type="button" class="secondary-button hidden">Остановить</button>
        <button id="assistant-chat-send" type="submit" class="primary-button" disabled>Отправить</button>
      </div>
    </form>
  `;
  const log = container.querySelector('#assistant-chat-log');
  const status = container.querySelector('#assistant-chat-status');
  const input = container.querySelector('#assistant-chat-input');
  const form = container.querySelector('form');
  const send = container.querySelector('#assistant-chat-send');
  const stop = container.querySelector('#assistant-chat-stop');
  const newChat = container.querySelector('#assistant-chat-new');
  let history = [];
  let pending = null;
  let availability = '';

  function updateStatus(data) {
    const previous = availability;
    availability = !data.enabled ? 'Включите локальную модель в настройках ассистента.'
      : data.local === false ? 'Чат работает только с локальной моделью. Удалённая модель доступна в разделе «Инструменты».'
      : '';
    if (!pending && (!status.textContent || status.textContent === previous)) status.textContent = availability;
  }

  function controls() {
    const returnFocus = !pending && document.activeElement === stop;
    input.readOnly = Boolean(pending);
    send.disabled = Boolean(pending) || !input.value.trim();
    send.classList.toggle('hidden', Boolean(pending));
    stop.classList.toggle('hidden', !pending);
    newChat.disabled = !pending && !history.length && !input.value;
    if (returnFocus) input.focus();
  }

  function append({ role, content }) {
    const message = document.createElement('div');
    message.className = 'assistant-chat-message';
    message.dataset.role = role;
    const author = document.createElement('strong');
    author.textContent = role === 'user' ? 'Вы' : 'Ассистент';
    message.append(author, document.createTextNode(content));
    log.append(message);
    log.scrollTop = log.scrollHeight;
    return message;
  }

  function cancel(reason = 'Ответ остановлен. Сообщение осталось в поле ввода.') {
    if (!pending) return;
    pending.controller.abort();
    pending.message.remove();
    input.value = pending.draft;
    pending = null;
    status.textContent = reason;
    controls();
  }

  function reset() {
    cancel();
    history = [];
    input.value = '';
    log.replaceChildren();
    status.textContent = availability;
    controls();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !input.value.trim()) return;
    const user = { role: 'user', content: input.value.trim() };
    const messages = [...history, user];
    // Bound the request even when earlier replies or escaped characters are very long.
    while (JSON.stringify(messages).length > 64000) messages.splice(0, 2);
    const controller = new AbortController();
    pending = { controller, message: append(user), draft: input.value };
    input.value = '';
    controls();
    status.textContent = 'Модель готовит ответ…';
    stop.focus();
    try {
      const response = await fetchAssistant('/api/assistant/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages }), signal: controller.signal
      });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (data.status === 'disabled') {
        availability = data.message || 'Включите локальную модель в настройках ассистента.';
        cancel(availability);
        return;
      }
      if (!response.ok || data.status !== 'completed' || typeof data.reply !== 'string' || !data.reply.trim()) {
        cancel(data.message || data.error?.message || 'Не удалось получить ответ. Повторите отправку.');
        return;
      }
      pending = null;
      availability = '';
      const assistant = { role: 'assistant', content: data.reply };
      append(assistant);
      history = [...messages, assistant].slice(-20);
      status.textContent = data.contextReduced || log.childElementCount > messages.length + 1
        ? 'Модель учитывает только последние сообщения.' : '';
      controls();
    } catch {
      if (!controller.signal.aborted) cancel('Нет связи с сервером. Повторите отправку.');
    }
  });

  input.addEventListener('input', controls);
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) form.requestSubmit();
  });
  stop.addEventListener('click', () => { cancel(); input.focus(); });
  newChat.addEventListener('click', () => { reset(); input.focus(); });
  controls();
  return { open: () => input.focus(), close: cancel, reset, updateStatus };
}

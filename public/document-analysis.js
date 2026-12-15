const pending = new Set(['extracting', 'waiting', 'queued', 'running', 'retry']);
const statusLabels = {
  extracting: 'Ждём распознавания текста.',
  waiting: 'Разбор начнётся автоматически.',
  queued: 'Документ в очереди на разбор.',
  running: 'ИИ выбирает фрагменты документа.',
  retry: 'Разбор прервался. Повторим автоматически.',
  failed: 'ИИ не смог разобрать текст. Документ сохранён.',
  partial: 'Удалось разобрать только часть текста.',
  archived: 'Документ в архиве. Разбор приостановлен.',
  disabled: 'Для автоматического разбора включите локальную модель в ассистенте.'
};

function excerpt({ label, quote, startLine, endLine }) {
  const figure = document.createElement('figure');
  const caption = document.createElement('figcaption');
  const locator = startLine === endLine ? `строка ${startLine}` : `строки ${startLine}–${endLine}`;
  caption.textContent = `${label} · ${locator}`;
  const text = document.createElement('blockquote');
  text.textContent = quote;
  figure.append(caption, text);
  return figure;
}

export function watchDocumentAnalysis(root, source, { onProcessing, onAccessLost }) {
  const version = source.current_version_id;
  const url = `/api/documents/${encodeURIComponent(source.id)}/analysis?versionId=${encodeURIComponent(version)}`;
  let stopped = false;
  let controller;
  let timer;
  let delay = 2000;
  let lastItems;
  root.innerHTML = `
    <div class="inspector-section-head"><h3>Разбор ИИ</h3><span></span></div>
    <p role="status" tabindex="-1"></p>
    <div data-excerpts></div>
    <details hidden><summary>Остальные фрагменты</summary><div></div></details>
    <button class="secondary-button" type="button" hidden></button>`;
  const status = root.querySelector('[role="status"]');
  const action = root.querySelector('button');
  const extra = root.querySelector('details');

  function current() {
    return !stopped && root.isConnected && !root.closest('.hidden');
  }

  function renderItems(items) {
    const signature = JSON.stringify(items);
    if (signature === lastItems) return;
    root.querySelector('[data-excerpts]').replaceChildren(...items.slice(0, 3).map(excerpt));
    extra.hidden = items.length <= 3;
    extra.querySelector('div').replaceChildren(...items.slice(3).map(excerpt));
    lastItems = signature;
  }

  function render({ documentAnalysis: analysis, versionNo, canRetry, processingStatus }) {
    if (processingStatus) onProcessing(processingStatus);
    root.hidden = !analysis;
    if (!analysis) {
      root.replaceChildren();
      return;
    }
    const { items, model } = analysis;
    root.dataset.status = analysis.status;
    const label = statusLabels[analysis.status] || (items.length
      ? 'Сверьте подсказки с исходным текстом.' : 'ИИ не нашёл подходящих фрагментов.');
    if (label !== status.textContent) status.textContent = label;
    const origin = root.querySelector('.inspector-section-head span');
    const metadata = [`Версия ${versionNo}`, model].filter(Boolean).join(' · ');
    if (origin.textContent !== metadata) origin.textContent = metadata;
    renderItems(items);
    action.hidden = !canRetry;
    if (canRetry) {
      action.textContent = 'Повторить разбор';
      action.onclick = () => refresh(true);
    }
    if (pending.has(analysis.status)) {
      timer = setTimeout(refresh, delay);
      delay = Math.min(delay + 1000, 15000);
    }
  }

  async function refresh(retry = false) {
    if (!current()) return;
    if (document.hidden && !retry) {
      timer = setTimeout(refresh, delay);
      return;
    }
    const hadFocus = document.activeElement === action;
    action.disabled = true;
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {
        method: retry ? 'POST' : 'GET',
        signal: controller.signal
      });
      if (!current()) return;
      if ([401, 403, 404].includes(response.status)) {
        onAccessLost();
        return;
      }
      const data = await response.json();
      if (!current()) return;
      if (data.error?.code === 'document_version_changed' || (response.ok && data.versionId !== version)) {
        root.textContent = 'Версия документа изменилась. Откройте карточку заново.';
        root.hidden = false;
        return;
      }
      if (!response.ok) {
        if (retry && response.status === 409) {
          status.textContent = data.error.message;
          if (data.error.code === 'document_analysis_unavailable') {
            // The source may have entered OCR again since the last status check.
            renderItems([]);
            action.hidden = true;
            timer = setTimeout(refresh, 0);
            return;
          }
          action.textContent = 'Обновить';
          action.onclick = () => refresh();
          return;
        }
        throw new Error();
      }
      render(data);
    } catch {
      if (!current()) return;
      root.hidden = false;
      status.textContent = retry
        ? 'Не удалось проверить запуск разбора. Обновите статус.'
        : 'Не удалось обновить разбор. Документ доступен.';
      action.hidden = false;
      action.textContent = 'Обновить';
      action.onclick = () => refresh();
    } finally {
      clearTimeout(timeout);
      action.disabled = false;
      if (hadFocus && current() && document.activeElement === document.body) {
        (action.hidden ? status : action).focus({ preventScroll: true });
      }
    }
  }

  refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller?.abort();
  };
}

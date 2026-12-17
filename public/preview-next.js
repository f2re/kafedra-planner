let pdfUrl;

const $p = (selector, root = document) => root.querySelector(selector);

function ensurePreviewStyles() {
  if ($p('#preview-next-styles')) return;
  const link = document.createElement('link');
  link.id = 'preview-next-styles';
  link.rel = 'stylesheet';
  link.href = '/preview-next.css';
  document.head.append(link);
}

function escapePreview(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

function statusText(value) {
  return {
    ready: 'готов',
    unavailable: 'недоступен',
    failed: 'ошибка',
    disabled: 'отключён',
    unsupported: 'не поддерживается',
    pending: 'формируется',
    used: 'выполнено',
    not_needed: 'не требовалось',
    empty: 'текст не найден'
  }[value] || value || 'неизвестно';
}

export function renderPreview(document, target = null) {
  const body = $p('#ux-inspector-body');
  if (!body || $p('#ux-inspector')?.classList.contains('hidden')) return;
  $p('#document-native-preview')?.remove();

  const previewUrl = document.previewUrl;
  pdfUrl = document.preview_media_type === 'application/pdf' ? previewUrl : null;
  const targetPage = Number(target?.page || target?.focusPage || target?.locator?.page || 0) || null;
  const frameSrc = previewUrl && targetPage ? `${previewUrl}#page=${targetPage}` : previewUrl;
  let canvas = '';
  if (previewUrl && document.preview_media_type === 'application/pdf') {
    canvas = `<iframe id="document-preview-frame" class="document-preview-frame" src="${escapePreview(frameSrc)}" title="Предпросмотр документа"></iframe>`;
  } else if (previewUrl && String(document.preview_media_type || '').startsWith('image/')) {
    canvas = `<div class="document-preview-image-wrap"><img id="document-preview-image" src="${escapePreview(previewUrl)}" alt="Предпросмотр исходного изображения"></div>`;
  } else {
    const reason = document.preview_error
      ? `Причина: ${document.preview_error}`
      : document.preview_status === 'pending'
        ? 'Предпросмотр формируется в фоновом процессе.'
        : 'Для офисных документов требуется LibreOffice; структурный текст остаётся доступен ниже.';
    canvas = `<div class="document-preview-unavailable"><strong>Предпросмотр ${escapePreview(statusText(document.preview_status))}</strong><span>${escapePreview(reason)}</span></div>`;
  }

  const html = `<section id="document-native-preview" class="inspector-section document-native-preview">
    <div class="inspector-section-head">
      <h3>Исходный вид</h3>
      <div class="preview-statuses">
        <span>OCR: ${escapePreview(statusText(document.ocr_status))}</span>
        <span>Предпросмотр: ${escapePreview(statusText(document.preview_status))}</span>
      </div>
    </div>
    <div class="preview-actions">
      <a class="secondary-button" href="${escapePreview(document.originalUrl)}" target="_blank" rel="noopener">Открыть оригинал</a>
      ${previewUrl ? `<a class="text-button" href="${escapePreview(previewUrl)}" target="_blank" rel="noopener">Открыть отдельно</a>` : ''}
      ${document.canEdit ? `<button class="secondary-button supporting-context-button" type="button" data-supporting-open data-target-kind="document" data-target-id="${escapePreview(document.id)}" data-target-label="${escapePreview(document.title || document.original_name || 'Документ')}">Сопроводительные</button>` : ''}
    </div>
    ${document.ocr_error ? `<div class="source-note">OCR: ${escapePreview(document.ocr_error)}</div>` : ''}
    ${canvas}
  </section>`;

  body.insertAdjacentHTML('afterbegin', html);
}

document.addEventListener('click', (event) => {
  const page = event.target.closest('[data-structure-page]');
  if (page && pdfUrl) {
    const frame = $p('#document-preview-frame');
    if (frame) frame.src = `${pdfUrl}#page=${Number(page.dataset.structurePage)}`;
  }
});

ensurePreviewStyles();

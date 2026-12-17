import { renderPreview } from './preview-next.js';
import { loadDocumentStructure } from './structure-next.js';

const $f = (selector, root = document) => root.querySelector(selector);
const $$f = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  history: [],
  requestSeq: 0,
  fullDocSeq: 0,
  lastFragmentArgs: null
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function ensureFragmentStyles() {
  if ($f('#source-fragment-viewer-styles')) return;
  const link = document.createElement('link');
  link.id = 'source-fragment-viewer-styles';
  link.rel = 'stylesheet';
  link.href = '/source-fragment-viewer.css';
  document.head.append(link);
}

async function apiJson(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
  }
  return data;
}

export function formatLocatorLabel(rawLocator) {
  if (!rawLocator || typeof rawLocator !== 'object') return '';
  let locator = rawLocator;
  if (locator.locator && typeof locator.locator === 'object') locator = locator.locator;

  if (locator.sheet) {
    if (locator.cell) return `лист «${locator.sheet}», ячейка ${String(locator.cell).toUpperCase()}`;
    if (locator.row) return `лист «${locator.sheet}», строка ${locator.row}`;
    return `лист «${locator.sheet}»`;
  }
  if (locator.table !== undefined && locator.table !== null && locator.table !== '') {
    const tablePart = /^\d+$/.test(String(locator.table))
      ? `таблица ${locator.table}`
      : String(locator.table);
    if (locator.row) return `${tablePart}, строка ${locator.row}`;
    if (locator.column) return `${tablePart}, столбец ${locator.column}`;
    return tablePart;
  }
  const startLine = Number(locator.line || locator.startLine || locator.lineStart || 0);
  const endLine = Number(locator.endLine || locator.lineEnd || startLine || 0);
  if (locator.page) {
    if (startLine && endLine && endLine !== startLine) {
      return `стр. ${locator.page}, строки ${startLine}–${endLine}`;
    }
    if (startLine) return `стр. ${locator.page}, строка ${startLine}`;
    return `стр. ${locator.page}`;
  }
  if (locator.paragraph) return `абзац ${locator.paragraph}`;
  if (startLine) {
    if (endLine && endLine !== startLine) return `строки ${startLine}–${endLine}`;
    return `строка ${startLine}`;
  }
  if (locator.row) return `строка ${locator.row}`;
  if (locator.cell) return `ячейка ${String(locator.cell).toUpperCase()}`;
  if (locator.blockId) return 'фрагмент документа';
  return '';
}

function captureCurrentInspectorSnapshot() {
  const inspector = $f('#ux-inspector');
  if (!inspector || inspector.classList.contains('hidden')) return null;
  const titleEl = $f('#ux-inspector-title', inspector);
  const eyebrowEl = $f('#ux-inspector-eyebrow', inspector);
  const bodyEl = $f('#ux-inspector-body', inspector);
  const actionsEl = $f('#ux-inspector-actions', inspector);
  if (!bodyEl) return null;
  const bodyFragment = document.createDocumentFragment();
  while (bodyEl.firstChild) bodyFragment.appendChild(bodyEl.firstChild);
  const actionsFragment = document.createDocumentFragment();
  if (actionsEl) {
    while (actionsEl.firstChild) actionsFragment.appendChild(actionsEl.firstChild);
  }
  const title = titleEl?.textContent || '';
  const eyebrow = eyebrowEl?.textContent || '';
  return {
    restore() {
      if (titleEl) titleEl.textContent = title;
      if (eyebrowEl) eyebrowEl.textContent = eyebrow;
      bodyEl.replaceChildren(bodyFragment);
      if (actionsEl) actionsEl.replaceChildren(actionsFragment);
      inspector.classList.remove('hidden');
      document.body.classList.add('inspector-open');
    }
  };
}

export function pushInspectorBack(entry) {
  if (!entry) return;
  const normalized = typeof entry === 'function' ? { restore: entry } : entry;
  if (typeof normalized.restore !== 'function') return;
  state.history.push(normalized);
  if (state.history.length > 12) state.history.shift();
}

export function popInspectorBack() {
  const entry = state.history.pop();
  if (!entry || typeof entry.restore !== 'function') return false;
  entry.restore();
  return true;
}

export function clearInspectorHistory() {
  state.history.length = 0;
}

function ensureHost() {
  const inspector = $f('#ux-inspector');
  if (inspector && $f('#ux-inspector-body', inspector)) {
    return {
      mode: 'inspector',
      root: inspector,
      eyebrow: $f('#ux-inspector-eyebrow', inspector),
      title: $f('#ux-inspector-title', inspector),
      body: $f('#ux-inspector-body', inspector),
      actions: $f('#ux-inspector-actions', inspector),
      closeButton: $f('#ux-inspector-close', inspector)
    };
  }
  let backdrop = $f('#source-fragment-modal-backdrop');
  let modal = $f('#source-fragment-modal');
  if (!backdrop || !modal) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="source-fragment-modal-backdrop" class="source-fragment-modal-backdrop hidden"></div>
      <section id="source-fragment-modal" class="source-fragment-modal hidden" role="dialog" aria-modal="true" aria-labelledby="source-fragment-modal-title">
        <header class="source-fragment-modal-head">
          <div>
            <div id="source-fragment-modal-eyebrow" class="eyebrow">Фрагмент документа</div>
            <h2 id="source-fragment-modal-title">Источник</h2>
          </div>
          <button id="source-fragment-modal-close" class="icon-button" type="button" aria-label="Закрыть">×</button>
        </header>
        <div id="source-fragment-modal-body" class="source-fragment-modal-body"></div>
        <footer id="source-fragment-modal-actions" class="source-fragment-modal-foot"></footer>
      </section>
    `);
    backdrop = $f('#source-fragment-modal-backdrop');
    modal = $f('#source-fragment-modal');
  }
  return {
    mode: 'modal',
    root: modal,
    backdrop,
    eyebrow: $f('#source-fragment-modal-eyebrow', modal),
    title: $f('#source-fragment-modal-title', modal),
    body: $f('#source-fragment-modal-body', modal),
    actions: $f('#source-fragment-modal-actions', modal),
    closeButton: $f('#source-fragment-modal-close', modal)
  };
}

function showHost(host) {
  if (host.mode === 'inspector') {
    host.root.classList.remove('hidden');
    $f('#sheet-backdrop')?.classList.remove('hidden');
    document.body.classList.add('inspector-open');
  } else {
    host.backdrop?.classList.remove('hidden');
    host.root.classList.remove('hidden');
  }
  requestAnimationFrame(() => host.closeButton?.focus());
}

function closeFallbackModal() {
  $f('#source-fragment-modal')?.classList.add('hidden');
  $f('#source-fragment-modal-backdrop')?.classList.add('hidden');
}

function buildFragmentApiUrl(sourceRef) {
  const docId = sourceRef.documentId;
  const params = new URLSearchParams();
  if (sourceRef.locator && Object.keys(sourceRef.locator).length) {
    params.set('locator', JSON.stringify(sourceRef.locator));
  }
  if (sourceRef.rawExcerpt) {
    params.set('raw', String(sourceRef.rawExcerpt).slice(0, 240));
  }
  const qs = params.toString();
  return `/api/documents/${encodeURIComponent(docId)}/fragment${qs ? `?${qs}` : ''}`;
}

function blockTypeLabel(block) {
  const loc = block.locator || {};
  if (loc.kind === 'docx_paragraph' || loc.kind === 'odf_paragraph') return `Абзац ${loc.paragraph || ''}`.trim();
  if (loc.kind === 'docx_table_cell' || loc.kind === 'odf_table_cell') return `Таблица ${loc.table || ''} · стр. ${loc.row || ''}`.trim();
  if (loc.kind === 'xlsx_cell') return `${loc.sheet || 'Лист'} · ${loc.cell || ''}`.trim();
  if (loc.kind === 'pdf_bbox' || loc.kind === 'ocr_bbox') return `Стр. ${loc.page || ''} · строка ${loc.line || ''}`.trim();
  if (loc.kind === 'text_line' || loc.line) return `Строка ${loc.line || block.sequence}`;
  return `Фрагмент ${block.sequence || ''}`.trim();
}

function isTableContext(blocks) {
  if (!blocks.length) return false;
  return blocks.some((b) =>
    b.type === 'table_cell'
    || b.type === 'spreadsheet_cell'
    || b.locator?.row !== undefined
    || b.metadata?.row !== undefined
  );
}

function excelColIndex(col) {
  if (typeof col === 'number' && Number.isFinite(col)) return col;
  const text = String(col || '').toUpperCase();
  if (/^\d+$/.test(text)) return Number(text);
  return [...text].reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0);
}

function renderContextTable(blocks, matchedSet) {
  const rows = new Map();
  let maxCol = 0;
  for (const block of blocks) {
    const rowNo = Number(block.locator?.row ?? block.metadata?.row ?? 0);
    if (!rowNo) continue;
    const colRaw = block.locator?.column ?? block.metadata?.column ?? (String(block.locator?.cell ?? block.metadata?.cell ?? '').match(/[A-Z]+/i)?.[0] || 1);
    const colNo = Math.max(1, excelColIndex(colRaw));
    if (!rows.has(rowNo)) rows.set(rowNo, new Map());
    const existing = rows.get(rowNo).get(colNo);
    if (!existing) rows.get(rowNo).set(colNo, [block]);
    else existing.push(block);
    maxCol = Math.max(maxCol, colNo);
  }
  const orderedRows = [...rows.keys()].sort((a, b) => a - b);
  if (!orderedRows.length) return '';

  const minRow = orderedRows[0];
  return `
    <div class="source-fragment-table-wrap">
      <table class="source-fragment-table">
        <tbody>
          ${orderedRows.map((rowNo) => {
            const cells = rows.get(rowNo);
            const rowBlocks = [...cells.values()].flat();
            const rowMatched = rowBlocks.some((b) => matchedSet.has(b.id));
            const isHeader = rowNo === minRow && !rowMatched && orderedRows.length > 1;
            const cls = [isHeader ? 'is-header' : '', rowMatched ? 'is-matched' : ''].filter(Boolean).join(' ');
            const rowCellsHtml = Array.from({ length: maxCol }, (_, idx) => {
              const cellBlocks = cells.get(idx + 1) || [];
              const cellMatched = cellBlocks.some((b) => matchedSet.has(b.id));
              const cellText = cellBlocks.map((b) => b.text).join(' ');
              return isHeader
                ? `<th scope="col">${esc(cellText)}</th>`
                : `<td class="${cellMatched ? 'is-matched' : ''}">${esc(cellText)}</td>`;
            }).join('');
            return `<tr class="${cls}" ${rowMatched ? 'aria-current="location"' : ''}>
              <th scope="row" class="source-fragment-row-num">${isHeader ? 'Шапка' : `Стр. ${rowNo}`}</th>
              ${rowCellsHtml}
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

function renderContextBlocks(fragment) {
  const blocks = fragment.contextBlocks || [];
  const matchedSet = new Set(fragment.matchedBlockIds || []);

  if (blocks.length && isTableContext(blocks)) {
    const tableHtml = renderContextTable(blocks, matchedSet);
    if (tableHtml) return tableHtml;
  }

  if (blocks.length) {
    return `<div class="source-fragment-blocks">
      ${blocks.map((block) => {
        const matched = matchedSet.has(block.id);
        return `<article class="source-fragment-block ${matched ? 'is-matched' : ''}" ${matched ? 'aria-current="location"' : ''}>
          <div class="source-fragment-block-head">
            <span>${esc(blockTypeLabel(block))}</span>
            ${matched ? '<span class="source-match-tag">Найденный фрагмент</span>' : ''}
          </div>
          <div class="source-fragment-block-text">${esc(block.text)}</div>
        </article>`;
      }).join('')}
    </div>`;
  }

  const lines = fragment.textLines || [];
  if (lines.length) {
    return `<div class="source-fragment-lines">
      ${lines.map((line) => `
        <div class="source-fragment-line ${line.matched ? 'is-matched' : ''}" ${line.matched ? 'aria-current="location"' : ''}>
          <span class="source-fragment-line-no">${Number(line.number)}</span>
          <span class="source-fragment-line-text">${esc(line.text)}</span>
        </div>
      `).join('')}
    </div>`;
  }

  return '<div class="empty-state">Текстовые блоки для этого документа ещё не сформированы. Вы можете открыть весь документ или скачать оригинал.</div>';
}

function parentActionLabel(parentKind) {
  if (parentKind === 'plan') return 'Перейти к плану';
  if (parentKind === 'directive') return 'Перейти к распоряжению';
  if (parentKind === 'meeting') return 'Перейти к заседанию';
  return 'Перейти к объекту';
}

function canOpenParent(sourceRef) {
  if (!sourceRef?.parentId) return false;
  if (sourceRef.parentKind === 'plan') return typeof window.kafedraOpenPlan === 'function';
  if (sourceRef.parentKind === 'directive') return typeof window.kafedraOpenDirectiveArchive === 'function';
  if (sourceRef.parentKind === 'meeting') return Boolean($f('[data-view="meetings"]') || typeof window.kafedraOpenMeeting === 'function');
  return false;
}

function openParentObject(sourceRef) {
  if (!sourceRef?.parentId) return;
  $f('#ux-inspector-close')?.click();
  closeFallbackModal();
  if (sourceRef.parentKind === 'plan') {
    window.kafedraOpenPlan?.(sourceRef.parentId);
  } else if (sourceRef.parentKind === 'directive') {
    window.kafedraOpenDirectiveArchive?.(sourceRef.parentId);
  } else if (sourceRef.parentKind === 'meeting') {
    if (typeof window.kafedraOpenMeeting === 'function') {
      window.kafedraOpenMeeting(sourceRef.parentId);
    } else {
      $f('[data-view="meetings"]')?.click();
    }
  }
}

export async function openFragment(sourceRef, options = {}) {
  ensureFragmentStyles();
  if (!sourceRef?.documentId) return false;

  if (typeof options.returnCallback === 'function') {
    pushInspectorBack({ restore: options.returnCallback });
  } else if (options.pushBack !== false && !$f('#ux-inspector-body .source-fragment-view')) {
    const snap = captureCurrentInspectorSnapshot();
    if (snap) pushInspectorBack(snap);
  }

  const seq = ++state.requestSeq;
  state.lastFragmentArgs = { sourceRef, options };
  const host = ensureHost();
  const locatorFallback = sourceRef.locatorLabel || formatLocatorLabel(sourceRef.locator) || 'фрагмент';

  if (host.eyebrow) host.eyebrow.textContent = options.parentLabel || sourceRef.parentLabel || 'Фрагмент источника';
  if (host.title) host.title.textContent = options.title || sourceRef.documentTitle || 'Фрагмент документа';
  host.body.innerHTML = `<div class="source-fragment-view" role="status" aria-live="polite">
    <div class="source-fragment-meta">
      <div class="source-fragment-badges">
        ${sourceRef.parentLabel ? `<span class="source-parent-pill">${esc(sourceRef.parentLabel)}</span>` : ''}
        <span class="source-locator-pill">${esc(locatorFallback)}</span>
      </div>
      <p class="source-fragment-doc-line">Загружаем точный фрагмент из документа…</p>
    </div>
  </div>`;
  if (host.actions) {
    host.actions.innerHTML = state.history.length
      ? '<button type="button" class="secondary-button" data-source-fragment-back>← Назад</button>'
      : '';
  }
  showHost(host);

  let fragment;
  try {
    fragment = await apiJson(buildFragmentApiUrl(sourceRef));
  } catch (error) {
    if (seq !== state.requestSeq) return false;
    host.body.innerHTML = `<div class="source-fragment-view">
      <div class="source-fragment-meta" role="alert">
        <strong>Не удалось загрузить фрагмент</strong>
        <p>${esc(error.message)}</p>
      </div>
      <div class="source-fragment-actions-bar">
        ${state.history.length ? '<button type="button" class="secondary-button" data-source-fragment-back>← Назад</button>' : ''}
        <button type="button" class="primary-button" data-source-open-full>Открыть весь документ</button>
      </div>
    </div>`;
    wireFragmentDomEvents(host, sourceRef, null, options);
    return false;
  }

  if (seq !== state.requestSeq) return false;

  const doc = fragment.document || {};
  const label = fragment.locatorLabel || locatorFallback;
  const taskTitle = options.itemTitle || options.title || sourceRef.rawExcerpt || '';
  const showParent = options.showParent !== false && canOpenParent(sourceRef);

  if (host.eyebrow) host.eyebrow.textContent = sourceRef.parentLabel || 'Фрагмент источника';
  if (host.title) host.title.textContent = doc.title || sourceRef.documentTitle || 'Документ';

  host.body.innerHTML = `<div class="source-fragment-view" data-source-fragment-doc="${esc(doc.id)}">
    <section class="source-fragment-meta">
      <div class="source-fragment-badges">
        ${sourceRef.parentLabel ? `<span class="source-parent-pill">${esc(sourceRef.parentLabel)}</span>` : ''}
        ${label ? `<span class="source-locator-pill">${esc(label)}</span>` : ''}
      </div>
      ${taskTitle ? `<h3 class="source-fragment-task-title">${esc(taskTitle)}</h3>` : ''}
      <div class="source-fragment-doc-line">
        <strong>${esc(doc.original_name || doc.title || 'Исходный документ')}</strong>
        ${fragment.totalBlocks ? `<span>· Показан контекст вокруг фрагмента (всего блоков в документе: ${Number(fragment.totalBlocks)})</span>` : ''}
      </div>
    </section>

    <section class="source-fragment-context">
      <div class="source-fragment-context-head">
        <h3>Фрагмент в контексте документа</h3>
        <span>${fragment.matchedBlockIds?.length ? `Совпадений: ${fragment.matchedBlockIds.length}` : 'Показаны ближайшие строки'}</span>
      </div>
      ${renderContextBlocks(fragment)}
    </section>

    <div class="source-fragment-actions-bar">
      <button type="button" class="primary-button" data-source-open-full>Открыть весь документ на этом месте</button>
      ${state.history.length ? '<button type="button" class="secondary-button" data-source-fragment-back>← Назад</button>' : ''}
      ${doc.originalUrl ? `<a class="secondary-button" href="${esc(doc.originalUrl)}" target="_blank" rel="noopener">Скачать оригинал</a>` : ''}
      ${showParent ? `<button type="button" class="quiet-button" data-source-open-parent>${esc(parentActionLabel(sourceRef.parentKind))}</button>` : ''}
    </div>
  </div>`;

  if (host.actions) {
    host.actions.innerHTML = `
      ${state.history.length ? '<button type="button" class="secondary-button" data-source-fragment-back>← Назад</button>' : ''}
      <button type="button" class="primary-button" data-source-open-full>Открыть весь документ</button>
    `;
  }

  wireFragmentDomEvents(host, sourceRef, fragment, options);
  return true;
}

function wireFragmentDomEvents(host, sourceRef, fragment, options) {
  const scope = host.root;
  const openFullTarget = {
    locator: fragment?.target || sourceRef.locator || {},
    raw: sourceRef.rawExcerpt || '',
    rawExcerpt: sourceRef.rawExcerpt || '',
    blockIds: fragment?.matchedBlockIds || [],
    page: fragment?.focusPage || sourceRef.locator?.page || null,
    sheet: fragment?.focusSheet || sourceRef.locator?.sheet || null,
    returnCallback: () => openFragment(sourceRef, { ...options, pushBack: false, returnCallback: null })
  };

  $$f('[data-source-open-full]', scope).forEach((btn) => {
    btn.addEventListener('click', () => {
      openFullDocument(sourceRef.documentId, openFullTarget);
    });
  });

  $$f('[data-source-fragment-back]', scope).forEach((btn) => {
    btn.addEventListener('click', () => {
      popInspectorBack();
    });
  });

  $$f('[data-source-open-parent]', scope).forEach((btn) => {
    btn.addEventListener('click', () => {
      if (typeof options.onOpenParent === 'function') options.onOpenParent(sourceRef);
      else openParentObject(sourceRef);
    });
  });
}

export async function openFullDocument(documentId, target = {}) {
  ensureFragmentStyles();
  if (!documentId) return false;

  if (typeof target.returnCallback === 'function') {
    pushInspectorBack({ restore: target.returnCallback });
  }

  window.dispatchEvent(new CustomEvent('kafedra:open-document-target', {
    detail: { documentId, target }
  }));

  if (typeof window.kafedraOpenDocumentWithTarget === 'function') {
    return window.kafedraOpenDocumentWithTarget(documentId, target);
  }

  const seq = ++state.fullDocSeq;
  const host = ensureHost();
  if (host.mode === 'modal') closeFallbackModal();

  const inspector = $f('#ux-inspector');
  const body = $f('#ux-inspector-body');
  const actions = $f('#ux-inspector-actions');
  const titleEl = $f('#ux-inspector-title');
  const eyebrowEl = $f('#ux-inspector-eyebrow');

  if (!inspector || !body) {
    window.open(`/api/documents/${encodeURIComponent(documentId)}/content?variant=original`, '_blank', 'noopener');
    return false;
  }

  if (eyebrowEl) eyebrowEl.textContent = 'Документ';
  if (titleEl) titleEl.textContent = 'Загрузка документа…';
  body.innerHTML = '<div class="empty-state" role="status">Открываем документ и ищем нужное место…</div>';
  if (actions) {
    actions.innerHTML = state.history.length
      ? '<button type="button" class="secondary-button" data-source-full-back>← Назад к фрагменту</button>'
      : '';
  }
  inspector.classList.remove('hidden');
  document.body.classList.add('inspector-open');

  const doc = await apiJson(`/api/documents/${encodeURIComponent(documentId)}`);
  if (seq !== state.fullDocSeq) return false;

  if (titleEl) titleEl.textContent = doc.title || doc.original_name || 'Документ';
  const focusLabel = formatLocatorLabel(target.locator || target);
  body.innerHTML = `
    <div id="lifecycle-document-inspector" data-source-id="${esc(doc.id)}" data-editable="${doc.lifecycle_status === 'active' ? 'true' : 'false'}">
      <div class="document-inspector-summary">
        <strong>${esc(doc.original_name || doc.title)}</strong>
        ${focusLabel ? `<span class="source-locator-pill">Переход к месту: ${esc(focusLabel)}</span>` : ''}
      </div>
    </div>`;

  if (actions) {
    actions.innerHTML = `
      ${state.history.length ? '<button type="button" class="secondary-button" data-source-full-back>← Назад</button>' : ''}
      <a class="secondary-button" href="${esc(doc.originalUrl || `/api/documents/${encodeURIComponent(doc.id)}/content?variant=original`)}" target="_blank" rel="noopener">Скачать оригинал</a>
    `;
    $f('[data-source-full-back]', actions)?.addEventListener('click', () => popInspectorBack());
  }

  renderPreview(doc, target);
  await loadDocumentStructure(doc.id, target);
  requestAnimationFrame(() => $f('#ux-inspector-close')?.focus());
  return true;
}

export function renderInlineProvenance(container, sourceRef, options = {}) {
  ensureFragmentStyles();
  if (!container || !sourceRef?.documentId) return null;

  container.querySelector('.source-inline-provenance')?.remove();
  const label = sourceRef.locatorLabel || formatLocatorLabel(sourceRef.locator) || 'фрагмент документа';
  const card = document.createElement('section');
  card.className = 'source-inline-provenance';
  card.setAttribute('aria-label', 'Источник в документе');
  card.innerHTML = `
    <div class="source-inline-provenance-head">
      <span class="source-inline-provenance-title">${esc(sourceRef.documentTitle || 'Исходный документ')}</span>
      <span class="source-locator-pill">${esc(label)}</span>
    </div>
    ${sourceRef.rawExcerpt ? `<p class="source-inline-provenance-excerpt">${esc(sourceRef.rawExcerpt)}</p>` : ''}
    <div class="source-inline-provenance-actions">
      <button type="button" class="secondary-button" data-inline-open-fragment>Показать задачу в документе</button>
      <button type="button" class="quiet-button" data-inline-open-full>Весь документ</button>
    </div>
  `;

  $f('[data-inline-open-fragment]', card)?.addEventListener('click', () => {
    openFragment(sourceRef, options);
  });
  $f('[data-inline-open-full]', card)?.addEventListener('click', () => {
    openFullDocument(sourceRef.documentId, {
      locator: sourceRef.locator || {},
      rawExcerpt: sourceRef.rawExcerpt || '',
      returnCallback: options.returnCallback || null
    });
  });

  container.append(card);
  return card;
}

export function renderCalendarInspectorProvenance(item) {
  const inspector = $f('#ux-inspector');
  const body = $f('#ux-inspector-body');
  if (!item || !inspector || inspector.classList.contains('hidden') || !body) return false;
  const sourceRef = item.source_ref || (item.source_document_id ? {
    domainKind: item.source_kind,
    domainId: item.source_id,
    parentKind: item.origin_kind || item.source_kind,
    parentId: item.origin_id || item.source_id,
    parentLabel: item.origin_label || null,
    documentId: item.source_document_id,
    documentTitle: item.origin_label || 'Исходный документ',
    locator: {},
    locatorLabel: '',
    rawExcerpt: item.description || item.title
  } : null);
  if (!sourceRef?.documentId) return false;

  const returnCallback = typeof window.kafedraOpenCalendarItem === 'function'
    ? () => window.kafedraOpenCalendarItem(item.id)
    : null;

  renderInlineProvenance(body, sourceRef, {
    title: item.title,
    itemTitle: item.title,
    returnCallback
  });
  return true;
}

document.addEventListener('click', (event) => {
  if (event.target.closest('#ux-inspector-close')) {
    clearInspectorHistory();
  }
  if (event.target.closest('#source-fragment-modal-close') || event.target === $f('#source-fragment-modal-backdrop')) {
    closeFallbackModal();
    clearInspectorHistory();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $f('#source-fragment-modal') && !$f('#source-fragment-modal').classList.contains('hidden')) {
    event.preventDefault();
    closeFallbackModal();
    clearInspectorHistory();
  }
});

window.addEventListener('kafedra-auth-changed', () => {
  state.requestSeq += 1;
  state.fullDocSeq += 1;
  clearInspectorHistory();
  closeFallbackModal();
});

ensureFragmentStyles();

window.kafedraSourceLinks = {
  openFragment,
  openFullDocument,
  renderInlineProvenance,
  renderCalendarInspectorProvenance,
  pushInspectorBack,
  popInspectorBack,
  clearInspectorHistory,
  formatLocatorLabel
};

const structureState = {
  documentId: null,
  data: null,
  selectedBlockId: null,
  matchedBlockIds: [],
  target: null,
  activePage: null,
  activeSheet: null
};

const $s = (selector, root = document) => root.querySelector(selector);
const $$s = (selector, root = document) => [...root.querySelectorAll(selector)];

function escapeStructure(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#039;');
}

async function structureApi(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
  return data;
}

function ensureStructureStyles() {
  if ($s('#structure-next-styles')) return;
  const link = document.createElement('link');
  link.id = 'structure-next-styles';
  link.rel = 'stylesheet';
  link.href = '/structure-next.css';
  document.head.append(link);
}

function locatorLabel(block) {
  const locator = block.locator || {};
  if (locator.kind === 'docx_paragraph') return `Абзац ${locator.paragraph}`;
  if (locator.kind === 'docx_table_cell') return `Таблица ${locator.table} · ${locator.row}:${locator.column}`;
  if (locator.kind === 'xlsx_cell') return `${locator.sheet} · ${locator.cell}`;
  if (locator.kind === 'pdf_bbox') return `Страница ${locator.page} · строка ${locator.line}`;
  if (locator.kind === 'odf_table_cell') return `${locator.table} · ${locator.row}:${locator.column}`;
  if (locator.kind === 'text_line') return `Строка ${locator.line}`;
  return block.type;
}

function blockHtml(block) {
  return `<button type="button" class="structure-block ${escapeStructure(block.type)}" data-structure-block="${escapeStructure(block.id)}">
    <span class="structure-block-text">${escapeStructure(block.text)}</span>
    <small>${escapeStructure(locatorLabel(block))}</small>
  </button>`;
}

function excelColumnNumber(column) {
  return [...String(column || '').toUpperCase()].reduce((total, char) => total * 26 + char.charCodeAt(0) - 64, 0);
}

function renderSpreadsheet(blocks) {
  const rows = new Map();
  let maxColumn = 0;
  for (const block of blocks) {
    const row = Number(block.metadata?.row || 0);
    const column = excelColumnNumber(block.metadata?.column);
    if (!row || !column || row > 200 || column > 50) continue;
    if (!rows.has(row)) rows.set(row, new Map());
    rows.get(row).set(column, block);
    maxColumn = Math.max(maxColumn, column);
  }
  const orderedRows = [...rows.keys()].sort((a, b) => a - b);
  if (!orderedRows.length) return '<div class="empty-state">На выбранном листе нет отображаемых ячеек.</div>';
  const header = Array.from({ length: maxColumn }, (_, index) => `<th>${index + 1}</th>`).join('');
  return `<div class="structure-sheet-wrap"><table class="structure-sheet"><thead><tr><th></th>${header}</tr></thead><tbody>${orderedRows.map((row) => `<tr><th>${row}</th>${Array.from({ length: maxColumn }, (_, index) => {
    const block = rows.get(row).get(index + 1);
    return block
      ? `<td><button type="button" data-structure-block="${escapeStructure(block.id)}">${escapeStructure(block.text)}</button></td>`
      : '<td></td>';
  }).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function renderPdf(blocks) {
  if (!blocks.length) return '<div class="empty-state">На выбранной странице не найден текстовый слой.</div>';
  const geometry = blocks.find((item) => item.geometry)?.geometry || {};
  const width = Number(geometry.pageWidth || 595);
  const height = Number(geometry.pageHeight || 842);
  return `<div class="structure-pdf-stage"><div class="structure-pdf-page" style="aspect-ratio:${width}/${height}">${blocks.map((block) => {
    const box = block.geometry || {};
    const left = width ? Number(box.x || 0) / width * 100 : 0;
    const top = height ? Number(box.y || 0) / height * 100 : 0;
    const boxWidth = width ? Math.max(1, Number(box.width || 0) / width * 100) : 100;
    const boxHeight = height ? Math.max(1, Number(box.height || 0) / height * 100) : 2;
    return `<button type="button" class="structure-pdf-line" data-structure-block="${escapeStructure(block.id)}" style="left:${left}%;top:${top}%;width:${boxWidth}%;height:${boxHeight}%" title="${escapeStructure(block.text)}">${escapeStructure(block.text)}</button>`;
  }).join('')}</div></div>`;
}

function visibleBlocks(data) {
  let blocks = data.blocks || [];
  if (structureState.activePage) blocks = blocks.filter((item) => Number(item.locator?.page) === Number(structureState.activePage));
  if (structureState.activeSheet) blocks = blocks.filter((item) => item.locator?.sheet === structureState.activeSheet);
  return blocks;
}

function renderFacets(data) {
  const pageButtons = (data.summary?.pages || []).map((page) => `<button type="button" class="structure-facet ${Number(structureState.activePage) === Number(page) ? 'active' : ''}" data-structure-page="${page}">Страница ${page}</button>`).join('');
  const sheetButtons = (data.summary?.sheets || []).map((sheet) => `<button type="button" class="structure-facet ${structureState.activeSheet === sheet ? 'active' : ''}" data-structure-sheet="${escapeStructure(sheet)}">${escapeStructure(sheet)}</button>`).join('');
  if (!pageButtons && !sheetButtons) return '';
  return `<div class="structure-facets">${pageButtons}${sheetButtons}</div>`;
}

function renderSource(data) {
  const blocks = visibleBlocks(data);
  const format = data.document?.detected_format;
  let body;
  if (format === 'pdf') body = renderPdf(blocks);
  else if (format === 'xlsx' || format === 'ods') body = renderSpreadsheet(blocks);
  else body = `<div class="structure-document-canvas">${blocks.map(blockHtml).join('') || '<div class="empty-state">Структурные блоки пока не построены.</div>'}</div>`;
  return `<section class="inspector-section structure-source-section">
    <div class="inspector-section-head"><h3>Источник документа</h3><span>${Number(data.summary?.blockCount || 0)} блоков</span></div>
    <p class="structure-helper">Нажмите фрагмент, чтобы использовать его как доказательство при исправлении поля.</p>
    ${renderFacets(data)}
    <div id="structure-source-view">${body}</div>
  </section>`;
}

function fieldInput(field, value) {
  const stringValue = value === null || value === undefined ? '' : String(value);
  if (field?.type === 'boolean') {
    return `<select name="value"><option value="true" ${value === true ? 'selected' : ''}>Да</option><option value="false" ${value === false ? 'selected' : ''}>Нет</option></select>`;
  }
  if (field?.type === 'text') return `<textarea name="value" rows="3">${escapeStructure(stringValue)}</textarea>`;
  if (field?.type === 'number') return `<input name="value" type="number" step="any" value="${escapeStructure(stringValue)}">`;
  if (field?.type === 'date') return `<input name="value" type="date" value="${escapeStructure(stringValue)}">`;
  return `<input name="value" type="text" value="${escapeStructure(stringValue)}">`;
}

function renderExtractions(data, canEdit) {
  if (!(data.extractions || []).length) return '';
  return `<section class="inspector-section structure-fields-section"><h3>Проверяемые поля</h3>${data.extractions.map((extraction) => {
    const fieldMap = new Map((extraction.fields || []).map((field) => [field.key, field]));
    return `<div class="structure-extraction"><div class="inspector-section-head"><strong>${escapeStructure(extraction.templateName)}</strong><span>${Math.round(Number(extraction.confidence || 0) * 100)}%</span></div>${Object.entries(extraction.values || {}).map(([key, value]) => {
      const field = fieldMap.get(key) || { key, label: key, type: 'string' };
      const evidence = extraction.evidence?.[key] || {};
      const override = extraction.overrides?.[key];
      return `<article class="structure-field-row" data-structure-field="${escapeStructure(key)}" data-extraction-id="${escapeStructure(extraction.id)}">
        <div class="structure-field-copy"><span>${escapeStructure(field.label || key)}</span><strong>${escapeStructure(typeof value === 'boolean' ? (value ? 'Да' : 'Нет') : value)}</strong><small>${override ? 'Исправлено вручную' : evidence.blockIds?.length ? 'Источник найден' : 'Источник требует выбора'}</small></div>
        <div class="structure-field-actions"><button type="button" class="text-button" data-show-evidence="${escapeStructure((evidence.blockIds || []).join(','))}">Показать источник</button>${canEdit ? `<button type="button" class="secondary-button" data-edit-structured-field="${escapeStructure(key)}">Исправить</button>` : ''}</div>
        <form class="structure-override-form hidden" data-override-form>
          <label class="field"><span>Новое значение</span>${fieldInput(field, value)}</label>
          <label class="field"><span>Причина</span><input name="reason" type="text" placeholder="Например, исправлена опечатка"></label>
          <div class="structure-selected-source">Доказательство: <strong data-selected-source-label>${evidence.blockIds?.length ? 'исходный фрагмент' : 'выберите фрагмент выше'}</strong></div>
          <div class="structure-override-actions"><button type="button" class="text-button" data-cancel-override>Отмена</button><button type="submit" class="primary-button">Сохранить</button></div>
        </form>
      </article>`;
    }).join('')}</div>`;
  }).join('')}</section>`;
}

function renderStructurePanel(data) {
  const body = $s('#ux-inspector-body');
  const source = $s('#lifecycle-document-inspector');
  if (!body || !source || source.dataset.sourceId !== data.document?.id) return;
  const canEdit = source.dataset.editable === 'true';
  $s('#structured-evidence-panel')?.remove();
  body.insertAdjacentHTML('beforeend', `<div id="structured-evidence-panel">${renderSource(data)}${renderExtractions(data, canEdit)}</div>`);
  if (structureState.selectedBlockId) selectBlock(structureState.selectedBlockId);
  if (structureState.matchedBlockIds?.length) applyEvidenceHighlight(structureState.matchedBlockIds, false);
}

function normalizedStructureText(value) {
  return String(value ?? '').trim().toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/\s+/g, ' ');
}

function matchTargetBlocks(target, blocks) {
  if (!target || !Array.isArray(blocks) || !blocks.length) return [];
  const requested = Array.isArray(target.blockIds)
    ? target.blockIds.filter((id) => blocks.some((item) => item.id === id))
    : [];
  if (requested.length) return requested;

  const locator = (target.locator && typeof target.locator === 'object') ? target.locator : target;
  if (locator.blockId && blocks.some((item) => item.id === locator.blockId)) return [locator.blockId];

  if (locator.sheet && locator.cell) {
    const cell = String(locator.cell).toUpperCase();
    const match = blocks.find((item) =>
      String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === String(locator.sheet)
      && String(item.locator?.cell ?? item.metadata?.cell ?? '').toUpperCase() === cell
    );
    if (match) return [match.id];
  }
  if (locator.sheet && locator.row) {
    const matches = blocks.filter((item) =>
      String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === String(locator.sheet)
      && Number(item.locator?.row ?? item.metadata?.row ?? 0) === Number(locator.row)
    );
    if (matches.length) return matches.map((item) => item.id);
  }
  if (locator.table !== undefined && locator.table !== null && locator.row) {
    const matches = blocks.filter((item) =>
      String(item.locator?.table ?? item.metadata?.table ?? '') === String(locator.table)
      && Number(item.locator?.row ?? item.metadata?.row ?? 0) === Number(locator.row)
    );
    if (matches.length) {
      if (locator.column) {
        const col = matches.filter((item) => Number(item.locator?.column ?? item.metadata?.column ?? 0) === Number(locator.column));
        if (col.length) return col.map((item) => item.id);
      }
      return matches.map((item) => item.id);
    }
  }
  if (locator.paragraph) {
    const matches = blocks.filter((item) => Number(item.locator?.paragraph ?? 0) === Number(locator.paragraph));
    if (matches.length) return matches.map((item) => item.id);
  }
  if (locator.page && locator.line) {
    const match = blocks.find((item) =>
      Number(item.locator?.page ?? item.metadata?.page ?? 0) === Number(locator.page)
      && Number(item.locator?.line ?? item.metadata?.line ?? 0) === Number(locator.line)
    );
    if (match) return [match.id];
  }
  const startLine = Number(locator.startLine || locator.lineStart || locator.line || 0);
  const endLine = Number(locator.endLine || locator.lineEnd || startLine || 0);
  if (startLine > 0) {
    const matches = blocks.filter((item) => {
      const s = Number(item.metadata?.textLineStart || 0);
      const e = Number(item.metadata?.textLineEnd || s);
      if (s > 0 && s <= endLine && e >= startLine) return true;
      const own = Number(item.locator?.line ?? item.metadata?.line ?? 0);
      return own > 0 && own >= startLine && own <= endLine;
    });
    if (matches.length) return matches.map((item) => item.id);
  }
  const raw = normalizedStructureText(target.raw || target.rawExcerpt || locator.quote || '');
  if (raw) {
    const exact = blocks.find((item) => {
      const text = normalizedStructureText(item.text);
      return text && (text.includes(raw) || (text.length >= 6 && raw.includes(text)));
    });
    if (exact) return [exact.id];
  }
  return [];
}

function scrollBehavior() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

function applyEvidenceHighlight(blockIds, shouldScroll = true) {
  const idSet = new Set(blockIds || []);
  $$s('[data-structure-block]').forEach((element) => {
    element.classList.toggle('evidence-highlight', idSet.has(element.dataset.structureBlock));
  });
  if (!shouldScroll || !blockIds?.length) return;
  const first = $s(`[data-structure-block="${CSS.escape(blockIds[0])}"]`);
  if (first) {
    requestAnimationFrame(() => first.scrollIntoView({ behavior: scrollBehavior(), block: 'center' }));
  }
}

export async function loadDocumentStructure(documentId, target = null) {
  structureState.documentId = documentId;
  structureState.selectedBlockId = null;
  structureState.target = target;
  structureState.matchedBlockIds = [];
  const data = await structureApi(`/api/documents/${encodeURIComponent(documentId)}/structure?limit=5000`);
  if (structureState.documentId !== documentId) return;
  structureState.data = data;

  const matchedIds = target ? matchTargetBlocks(target, data.blocks || []) : [];
  structureState.matchedBlockIds = matchedIds;
  const primary = matchedIds.length
    ? (data.blocks || []).find((item) => item.id === matchedIds[0])
    : null;

  const pages = data.summary?.pages || [];
  const sheets = data.summary?.sheets || [];
  const targetPage = Number(target?.page || target?.focusPage || primary?.locator?.page || primary?.metadata?.page || target?.locator?.page || 0) || null;
  const targetSheet = target?.sheet || target?.focusSheet || primary?.locator?.sheet || primary?.metadata?.sheet || target?.locator?.sheet || null;

  structureState.activePage = targetPage && pages.includes(targetPage) ? targetPage : (pages[0] || null);
  structureState.activeSheet = targetSheet && sheets.includes(targetSheet) ? targetSheet : (sheets[0] || null);

  renderStructurePanel(data);
  if (matchedIds.length) {
    applyEvidenceHighlight(matchedIds, true);
  }
}

function selectBlock(blockId) {
  structureState.selectedBlockId = blockId;
  $$s('[data-structure-block]').forEach((element) => element.classList.toggle('selected', element.dataset.structureBlock === blockId));
  const block = structureState.data?.blocks?.find((item) => item.id === blockId);
  $$s('[data-selected-source-label]').forEach((element) => {
    element.textContent = block ? locatorLabel(block) : 'выберите фрагмент выше';
  });
}

function showEvidence(ids) {
  const blockIds = Array.isArray(ids) ? ids.filter(Boolean) : String(ids || '').split(',').filter(Boolean);
  structureState.matchedBlockIds = blockIds;
  const block = blockIds.length ? structureState.data?.blocks?.find((item) => item.id === blockIds[0]) : null;
  if (block) {
    let rerender = false;
    if (block.locator?.page && Number(structureState.activePage) !== Number(block.locator.page)) {
      structureState.activePage = Number(block.locator.page);
      rerender = true;
    }
    if (block.locator?.sheet && structureState.activeSheet !== block.locator.sheet) {
      structureState.activeSheet = block.locator.sheet;
      rerender = true;
    }
    if (rerender) renderStructurePanel(structureState.data);
  }
  applyEvidenceHighlight(blockIds, true);
}

function parseOverrideValue(field, form) {
  const raw = new FormData(form).get('value');
  if (field?.type === 'boolean') return raw === 'true';
  if (field?.type === 'number') return Number(raw);
  return String(raw ?? '').trim();
}

async function submitOverride(form) {
  const row = form.closest('[data-extraction-id]');
  const extractionId = row.dataset.extractionId;
  const fieldKey = row.dataset.structureField;
  const extraction = structureState.data?.extractions?.find((item) => item.id === extractionId);
  const field = extraction?.fields?.find((item) => item.key === fieldKey) || { type: 'string' };
  const selected = structureState.data?.blocks?.find((item) => item.id === structureState.selectedBlockId);
  const currentEvidence = extraction?.evidence?.[fieldKey] || {};
  const body = {
    value: parseOverrideValue(field, form),
    locator: selected ? { ...selected.locator, blockId: selected.id } : (currentEvidence.locator || {}),
    reason: String(new FormData(form).get('reason') || '').trim() || null
  };
  await structureApi(`/api/template-extractions/${encodeURIComponent(extractionId)}/fields/${encodeURIComponent(fieldKey)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  await loadDocumentStructure(structureState.documentId);
  const toast = $s('#toast');
  if (toast) {
    toast.textContent = 'Исправление сохранено отдельно от автоматического результата.';
    toast.classList.remove('hidden');
    setTimeout(() => toast.classList.add('hidden'), 3500);
  }
}

document.addEventListener('click', (event) => {
  const block = event.target.closest('[data-structure-block]');
  if (block) selectBlock(block.dataset.structureBlock);
  const page = event.target.closest('[data-structure-page]');
  if (page) {
    structureState.activePage = Number(page.dataset.structurePage);
    renderStructurePanel(structureState.data);
  }
  const sheet = event.target.closest('[data-structure-sheet]');
  if (sheet) {
    structureState.activeSheet = sheet.dataset.structureSheet;
    renderStructurePanel(structureState.data);
  }
  const evidence = event.target.closest('[data-show-evidence]');
  if (evidence) showEvidence(evidence.dataset.showEvidence);
  const edit = event.target.closest('[data-edit-structured-field]');
  if (edit) {
    const row = edit.closest('[data-extraction-id]');
    row.querySelector('[data-override-form]')?.classList.remove('hidden');
    row.querySelector('[name="value"]')?.focus();
  }
  const cancel = event.target.closest('[data-cancel-override]');
  if (cancel) cancel.closest('[data-override-form]')?.classList.add('hidden');
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('[data-override-form]');
  if (!form) return;
  event.preventDefault();
  submitOverride(form).catch((error) => {
    const toast = $s('#toast');
    if (toast) {
      toast.textContent = error.message;
      toast.classList.remove('hidden');
    }
  });
});

window.addEventListener('kafedra:focus-document-target', (event) => {
  const detail = event.detail || {};
  if (detail.documentId) {
    loadDocumentStructure(detail.documentId, detail.target || null).catch(() => {});
  }
});

window.kafedraStructureJump = {
  loadAndFocus: (documentId, target = null) => loadDocumentStructure(documentId, target),
  focusBlocks: showEvidence
};

ensureStructureStyles();

import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { formatLocatorLabel, normalizeLocator } from './source-links.mjs';

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function normalized(value) {
  return String(value ?? '').trim().toLocaleLowerCase('ru-RU').replaceAll('ё', 'е').replace(/\s+/g, ' ');
}

export function replaceDocumentBlocks(database, {
  documentVersionId,
  blocks,
  extractor,
  version,
  now = new Date().toISOString()
}) {
  const source = Array.isArray(blocks) ? blocks.filter((item) => String(item?.text || '').trim()) : [];
  database.run('DELETE FROM document_blocks WHERE document_version_id = ?', documentVersionId);
  let line = 1;
  source.forEach((item, index) => {
    const text = String(item.text || '').trim();
    const lineCount = Math.max(1, text.split('\n').length);
    const metadata = {
      ...(item.metadata || {}),
      textLineStart: line,
      textLineEnd: line + lineCount - 1
    };
    database.run(`
      INSERT INTO document_blocks(
        id, document_version_id, sequence_no, block_type, text,
        locator_json, geometry_json, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, newId('block'), documentVersionId, index + 1, item.type || 'paragraph', text,
    JSON.stringify(item.locator || {}), item.geometry ? JSON.stringify(item.geometry) : null,
    JSON.stringify(metadata), now);
    line += lineCount;
  });
  database.run(`
    UPDATE document_versions
    SET structure_status = ?, structure_extractor = ?, structure_version = ?
    WHERE id = ?
  `, source.length ? 'ready' : 'empty', extractor || null, version || null, documentVersionId);
  return source.length;
}

function rowsToBlocks(rows) {
  return rows.map((row) => ({
    id: row.id,
    sequence: row.sequence_no,
    type: row.block_type,
    text: row.text,
    locator: parseJson(row.locator_json, {}),
    geometry: parseJson(row.geometry_json, null),
    metadata: parseJson(row.metadata_json, {})
  }));
}

export function resolveEvidenceBlocks(evidence, blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return [];
  const rawLocator = (evidence && typeof evidence === 'object' && ('locator' in evidence || 'raw' in evidence || 'rawExcerpt' in evidence))
    ? (evidence.locator || {})
    : (evidence || {});
  const locator = normalizeLocator(rawLocator);

  if (locator.blockId && blocks.some((item) => item.id === locator.blockId)) {
    return [locator.blockId];
  }

  if (locator.sheet && locator.cell) {
    const targetCell = String(locator.cell).toUpperCase();
    const match = blocks.find((item) =>
      String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === locator.sheet
      && String(item.locator?.cell ?? item.metadata?.cell ?? '').toUpperCase() === targetCell
    );
    if (match) return [match.id];
  }

  if (locator.sheet && locator.row) {
    const targetRow = Number(locator.row);
    const rowMatches = blocks.filter((item) =>
      String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === locator.sheet
      && Number(item.locator?.row ?? item.metadata?.row ?? 0) === targetRow
    );
    if (rowMatches.length) {
      if (locator.column) {
        const colMatches = rowMatches.filter((item) => Number(item.locator?.column ?? item.metadata?.column ?? 0) === Number(locator.column));
        if (colMatches.length) return colMatches.map((item) => item.id);
      }
      return rowMatches.map((item) => item.id);
    }
  }

  if (locator.table !== undefined && locator.table !== null && locator.row) {
    const targetTable = String(locator.table);
    const targetRow = Number(locator.row);
    const rowMatches = blocks.filter((item) =>
      String(item.locator?.table ?? item.metadata?.table ?? '') === targetTable
      && Number(item.locator?.row ?? item.metadata?.row ?? 0) === targetRow
    );
    if (rowMatches.length) {
      if (locator.column) {
        const colMatches = rowMatches.filter((item) => Number(item.locator?.column ?? item.metadata?.column ?? 0) === Number(locator.column));
        if (colMatches.length) return colMatches.map((item) => item.id);
      }
      return rowMatches.map((item) => item.id);
    }
  }

  if (locator.paragraph) {
    const targetParagraph = Number(locator.paragraph);
    const matches = blocks.filter((item) => Number(item.locator?.paragraph ?? 0) === targetParagraph);
    if (matches.length) return matches.map((item) => item.id);
  }

  if (locator.page && locator.line) {
    const targetPage = Number(locator.page);
    const targetLine = Number(locator.line);
    const match = blocks.find((item) =>
      Number(item.locator?.page ?? item.metadata?.page ?? 0) === targetPage
      && Number(item.locator?.line ?? item.metadata?.line ?? 0) === targetLine
    );
    if (match) return [match.id];
  }

  const startLine = Number(locator.startLine || locator.lineStart || locator.line || 0);
  const endLine = Number(locator.endLine || locator.lineEnd || startLine || 0);
  if (startLine > 0) {
    const pageFiltered = locator.page
      ? blocks.filter((item) => Number(item.locator?.page ?? item.metadata?.page ?? 0) === Number(locator.page))
      : blocks;
    const pool = pageFiltered.length ? pageFiltered : blocks;
    const matches = pool.filter((item) => {
      const start = Number(item.metadata?.textLineStart || 0);
      const end = Number(item.metadata?.textLineEnd || start);
      if (start > 0 && start <= endLine && end >= startLine) return true;
      const ownLine = Number(item.locator?.line ?? item.metadata?.line ?? 0);
      return ownLine > 0 && ownLine >= startLine && ownLine <= endLine;
    });
    if (matches.length) return matches.map((item) => item.id);
  }

  const raw = normalized(evidence?.raw || evidence?.rawExcerpt || rawLocator?.quote || rawLocator?.raw);
  if (raw) {
    const scopedPool = locator.page
      ? blocks.filter((item) => Number(item.locator?.page ?? item.metadata?.page ?? 0) === Number(locator.page))
      : locator.sheet
        ? blocks.filter((item) => String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === locator.sheet)
        : blocks;
    const pool = scopedPool.length ? scopedPool : blocks;
    const exact = pool.find((item) => {
      const blockText = normalized(item.text);
      if (!blockText) return false;
      return blockText.includes(raw) || (blockText.length >= 6 && raw.includes(blockText));
    });
    if (exact) return [exact.id];
  }

  return [];
}

function extractionRows(database, versionId, blocks) {
  const rows = database.all(`
    SELECT te.*, t.name AS template_name, t.document_type AS template_document_type, t.fields_json
    FROM template_extractions te
    JOIN document_templates t ON t.id = te.template_id
    WHERE te.document_version_id = ?
    ORDER BY te.created_at DESC
  `, versionId);
  return rows.map((row) => {
    const payload = parseJson(row.values_json, {});
    const machineValues = payload.values || {};
    const machineEvidence = payload.evidence || {};
    const overrides = database.all(`
      SELECT * FROM extraction_value_overrides
      WHERE template_extraction_id = ? AND superseded_at IS NULL
      ORDER BY created_at
    `, row.id);
    const values = { ...machineValues };
    const evidence = { ...machineEvidence };
    const overrideMap = {};
    for (const override of overrides) {
      values[override.field_key] = parseJson(override.value_json, null);
      evidence[override.field_key] = {
        ...(machineEvidence[override.field_key] || {}),
        locator: parseJson(override.locator_json, {}),
        manual: true,
        reason: override.reason,
        actor: override.actor,
        createdAt: override.created_at
      };
      overrideMap[override.field_key] = {
        id: override.id,
        reason: override.reason,
        actor: override.actor,
        createdAt: override.created_at
      };
    }
    const resolvedEvidence = Object.fromEntries(Object.entries(evidence).map(([key, item]) => [key, {
      ...item,
      blockIds: resolveEvidenceBlocks(item, blocks)
    }]));
    return {
      id: row.id,
      templateId: row.template_id,
      templateName: row.template_name,
      documentType: row.template_document_type,
      confidence: row.confidence,
      status: row.status,
      fields: parseJson(row.fields_json, []),
      machineValues,
      values,
      evidence: resolvedEvidence,
      overrides: overrideMap,
      missing: parseJson(row.missing_json, []).filter((item) => !overrideMap[item.key])
    };
  });
}

export function getDocumentStructure(database, workspaceId, documentId, {
  limit = 2000,
  offset = 0,
  page = null,
  sheet = null
} = {}) {
  const document = database.get(`
    SELECT d.id, d.title, d.document_type, d.status, d.current_version_id,
      dv.original_name, dv.detected_format, dv.processing_status, dv.structure_status,
      dv.structure_extractor, dv.structure_version, dv.uploaded_at
    FROM documents d
    JOIN document_versions dv ON dv.id = d.current_version_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, documentId);
  if (!document) return null;

  const allBlocks = rowsToBlocks(database.all(`
    SELECT * FROM document_blocks
    WHERE document_version_id = ?
    ORDER BY sequence_no
  `, document.current_version_id));
  const pages = [...new Set(allBlocks.map((item) => item.locator?.page).filter(Boolean))].sort((a, b) => a - b);
  const sheets = [...new Set(allBlocks.map((item) => item.locator?.sheet).filter(Boolean))];
  const filtered = allBlocks.filter((item) => {
    if (page && Number(item.locator?.page) !== Number(page)) return false;
    if (sheet && item.locator?.sheet !== sheet) return false;
    return true;
  });
  const start = Math.max(0, Number(offset) || 0);
  const end = start + Math.min(5000, Math.max(1, Number(limit) || 2000));
  return {
    document,
    summary: {
      blockCount: allBlocks.length,
      pages,
      sheets,
      types: Object.fromEntries([...new Set(allBlocks.map((item) => item.type))]
        .map((type) => [type, allBlocks.filter((item) => item.type === type).length]))
    },
    blocks: filtered.slice(start, end),
    hasMore: filtered.length > end,
    extractions: extractionRows(database, document.current_version_id, allBlocks)
  };
}

function buildTargetLocator(target = {}) {
  const base = normalizeLocator(target.locator);
  const merged = { ...base };
  for (const key of ['blockId', 'sheet', 'cell', 'table', 'row', 'column', 'paragraph', 'page', 'line', 'startLine', 'endLine', 'lineStart', 'lineEnd', 'quote', 'kind']) {
    if (target[key] !== undefined && target[key] !== null && target[key] !== '') {
      merged[key] = target[key];
    }
  }
  return normalizeLocator(merged);
}

function tableOrSheetContext(allBlocks, matchedBlocks) {
  const first = matchedBlocks[0];
  const sheet = first.locator?.sheet ?? first.metadata?.sheet ?? null;
  const table = first.locator?.table ?? first.metadata?.table ?? null;
  const sameGroup = allBlocks.filter((item) => {
    if (sheet) return String(item.locator?.sheet ?? item.metadata?.sheet ?? '') === String(sheet);
    if (table !== null && table !== undefined) return String(item.locator?.table ?? item.metadata?.table ?? '') === String(table);
    return false;
  });
  if (!sameGroup.length) return null;
  const rowNumbers = sameGroup
    .map((item) => Number(item.locator?.row ?? item.metadata?.row ?? 0))
    .filter((num) => num > 0);
  if (!rowNumbers.length) return null;
  const headerRow = Math.min(...rowNumbers);
  const matchedRows = matchedBlocks
    .map((item) => Number(item.locator?.row ?? item.metadata?.row ?? 0))
    .filter((num) => num > 0);
  if (!matchedRows.length) return null;
  const minMatched = Math.min(...matchedRows);
  const maxMatched = Math.max(...matchedRows);
  return sameGroup.filter((item) => {
    const rowNo = Number(item.locator?.row ?? item.metadata?.row ?? 0);
    return rowNo === headerRow || (rowNo >= minMatched - 1 && rowNo <= maxMatched + 1);
  });
}

function splitExtractedLines(text) {
  return String(text || '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .map((value, index) => ({ number: index + 1, text: value }));
}

function resolveTextLineWindow(allLines, targetLocator, rawText, matchedStartLine, matchedEndLine) {
  if (!allLines.length) return { matchedNumbers: [], textLines: [] };
  let start = matchedStartLine || Number(targetLocator.startLine || targetLocator.line || 0);
  let end = matchedEndLine || Number(targetLocator.endLine || start || 0);
  if (!start && rawText) {
    const needle = normalized(rawText);
    const hit = needle
      ? allLines.find((line) => {
          const hay = normalized(line.text);
          return hay && (hay.includes(needle) || (hay.length >= 6 && needle.includes(hay)));
        })
      : null;
    if (hit) {
      start = hit.number;
      end = hit.number;
    }
  }
  const matchedNumbers = [];
  if (start > 0) {
    const finalEnd = Math.max(start, end || start);
    for (let n = start; n <= finalEnd && n <= allLines.length; n += 1) {
      matchedNumbers.push(n);
    }
    const from = Math.max(0, start - 1 - 3);
    const to = Math.min(allLines.length, finalEnd + 3);
    return {
      matchedNumbers,
      textLines: allLines.slice(from, to).map((line) => ({
        ...line,
        matched: line.number >= start && line.number <= finalEnd
      }))
    };
  }
  return {
    matchedNumbers: [],
    textLines: allLines.slice(0, 8).map((line) => ({ ...line, matched: false }))
  };
}

export function getDocumentFragment(database, workspaceId, documentId, target = {}) {
  const doc = database.get(`
    SELECT d.id, d.title, d.document_type, d.status, d.lifecycle_status, d.current_version_id,
      dv.original_name, dv.media_type, dv.detected_format, dv.processing_status,
      dv.extracted_text, dv.structure_status, dv.preview_status, dv.preview_media_type
    FROM documents d
    JOIN document_versions dv ON dv.id = d.current_version_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, documentId);
  if (!doc) return null;
  if (doc.lifecycle_status && doc.lifecycle_status !== 'active') {
    throw new AppError('document_inactive', 'Сначала восстановите документ.', 409);
  }

  const allBlocks = rowsToBlocks(database.all(`
    SELECT * FROM document_blocks
    WHERE document_version_id = ?
    ORDER BY sequence_no
  `, doc.current_version_id));

  const targetLocator = buildTargetLocator(target);
  const rawText = String(target.raw ?? target.rawExcerpt ?? targetLocator.quote ?? '').trim();
  const allLines = splitExtractedLines(doc.extracted_text);

  let matchedBlockIds = [];
  let contextBlocks = [];
  let primaryBlock = null;
  let lineStart = null;
  let lineEnd = null;
  let textLines = [];

  if (allBlocks.length > 0) {
    const requestedIds = Array.isArray(target.blockIds)
      ? target.blockIds.filter((id) => allBlocks.some((block) => block.id === id))
      : [];
    matchedBlockIds = requestedIds.length
      ? requestedIds
      : resolveEvidenceBlocks({ locator: targetLocator, raw: rawText }, allBlocks);

    const matchedSet = new Set(matchedBlockIds);
    const matchedBlocks = allBlocks.filter((block) => matchedSet.has(block.id));
    primaryBlock = matchedBlocks[0] || null;

    if (matchedBlocks.length > 0) {
      const tableContext = (
        (primaryBlock.locator?.table !== undefined && primaryBlock.locator?.table !== null)
        || primaryBlock.locator?.sheet
        || primaryBlock.metadata?.table !== undefined
        || primaryBlock.metadata?.sheet
      ) ? tableOrSheetContext(allBlocks, matchedBlocks) : null;

      if (tableContext && tableContext.length) {
        contextBlocks = tableContext;
      } else {
        const indices = matchedBlocks.map((block) => allBlocks.indexOf(block)).filter((idx) => idx >= 0);
        const minIndex = Math.min(...indices);
        const maxIndex = Math.max(...indices);
        contextBlocks = allBlocks.slice(Math.max(0, minIndex - 2), Math.min(allBlocks.length, maxIndex + 3));
      }
    } else {
      const scoped = allBlocks.filter((item) => {
        if (targetLocator.page && Number(item.locator?.page ?? item.metadata?.page ?? 0) !== Number(targetLocator.page)) return false;
        if (targetLocator.sheet && String(item.locator?.sheet ?? item.metadata?.sheet ?? '') !== targetLocator.sheet) return false;
        return true;
      });
      contextBlocks = (scoped.length ? scoped : allBlocks).slice(0, 5);
    }

    const lineStarts = matchedBlocks
      .map((item) => Number(item.metadata?.textLineStart ?? item.locator?.line ?? 0))
      .filter((n) => n > 0);
    const lineEnds = matchedBlocks
      .map((item) => Number(item.metadata?.textLineEnd ?? item.locator?.line ?? 0))
      .filter((n) => n > 0);
    lineStart = (lineStarts.length ? Math.min(...lineStarts) : Number(targetLocator.startLine || targetLocator.line || 0)) || null;
    lineEnd = (lineEnds.length ? Math.max(...lineEnds) : Number(targetLocator.endLine || lineStart || 0)) || null;

    if (allLines.length) {
      textLines = resolveTextLineWindow(allLines, targetLocator, rawText, lineStart, lineEnd).textLines;
    } else {
      textLines = contextBlocks.map((block, index) => ({
        number: Number(block.metadata?.textLineStart || block.locator?.line || index + 1),
        text: block.text,
        matched: matchedSet.has(block.id)
      }));
    }
  } else {
    const resolvedLines = resolveTextLineWindow(allLines, targetLocator, rawText, null, null);
    const matchedNumSet = new Set(resolvedLines.matchedNumbers);
    lineStart = resolvedLines.matchedNumbers.length ? resolvedLines.matchedNumbers[0] : null;
    lineEnd = resolvedLines.matchedNumbers.length ? resolvedLines.matchedNumbers.at(-1) : null;
    textLines = resolvedLines.textLines;

    const minIndex = lineStart ? Math.max(0, lineStart - 1 - 2) : 0;
    const maxIndex = lineEnd ? Math.min(allLines.length, lineEnd + 2) : Math.min(allLines.length, 5);
    contextBlocks = allLines.slice(minIndex, maxIndex).map((line) => ({
      id: `line-${line.number}`,
      sequence: line.number,
      type: 'line',
      text: line.text,
      locator: { kind: 'text_line', line: line.number },
      geometry: null,
      metadata: { textLineStart: line.number, textLineEnd: line.number }
    }));
    matchedBlockIds = contextBlocks
      .filter((block) => matchedNumSet.has(block.sequence))
      .map((block) => block.id);
    primaryBlock = contextBlocks.find((block) => matchedNumSet.has(block.sequence)) || null;
  }

  const focusPage = Number(primaryBlock?.locator?.page ?? primaryBlock?.metadata?.page ?? targetLocator.page ?? 0) || null;
  const focusSheet = primaryBlock?.locator?.sheet ?? primaryBlock?.metadata?.sheet ?? targetLocator.sheet ?? null;
  const focusTable = primaryBlock?.locator?.table ?? primaryBlock?.metadata?.table ?? targetLocator.table ?? null;
  const focusRow = Number(primaryBlock?.locator?.row ?? primaryBlock?.metadata?.row ?? targetLocator.row ?? 0) || null;

  const effectiveLocator = Object.keys(targetLocator).length
    ? targetLocator
    : normalizeLocator(primaryBlock?.locator || (lineStart ? { startLine: lineStart, endLine: lineEnd || lineStart } : {}));

  return {
    document: {
      id: doc.id,
      title: doc.title,
      original_name: doc.original_name,
      mime_type: doc.media_type,
      detected_format: doc.detected_format,
      lifecycle_status: doc.lifecycle_status,
      processing_status: doc.processing_status,
      preview_status: doc.preview_status,
      preview_media_type: doc.preview_media_type,
      previewUrl: doc.preview_status === 'ready'
        ? `/api/documents/${encodeURIComponent(doc.id)}/content?variant=preview`
        : null,
      originalUrl: `/api/documents/${encodeURIComponent(doc.id)}/content?variant=original`
    },
    target: targetLocator,
    locatorLabel: formatLocatorLabel(effectiveLocator),
    matchedBlockIds,
    primaryBlock: primaryBlock || null,
    page: focusPage,
    sheet: focusSheet,
    table: focusTable,
    row: focusRow,
    lineStart,
    lineEnd,
    focusPage,
    focusSheet,
    contextBlocks,
    textLines,
    textSnippet: textLines.map((line) => line.text).join('\n'),
    totalBlocks: allBlocks.length || allLines.length
  };
}

export function setExtractionValueOverride(database, workspaceId, extractionId, fieldKey, {
  value,
  locator = {},
  reason = null,
  actor = 'operator'
}, now = new Date().toISOString()) {
  const extraction = database.get(`
    SELECT te.id, te.document_version_id, d.id AS document_id, d.lifecycle_status, t.fields_json
    FROM template_extractions te
    JOIN document_templates t ON t.id = te.template_id
    JOIN document_versions dv ON dv.id = te.document_version_id
    JOIN documents d ON d.id = dv.document_id
    WHERE te.id = ? AND d.workspace_id = ?
  `, extractionId, workspaceId);
  if (!extraction) return null;
  if (extraction.lifecycle_status !== 'active') throw new AppError('document_inactive', 'Сначала восстановите документ.', 409);
  const knownField = parseJson(extraction.fields_json, []).some((field) => field.key === fieldKey);
  if (!knownField) return null;

  return database.transaction(() => {
    database.run(`
      UPDATE extraction_value_overrides
      SET superseded_at = ?
      WHERE template_extraction_id = ? AND field_key = ? AND superseded_at IS NULL
    `, now, extractionId, fieldKey);
    const id = newId('override');
    database.run(`
      INSERT INTO extraction_value_overrides(
        id, workspace_id, template_extraction_id, field_key, value_json,
        locator_json, reason, actor, created_at, superseded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `, id, workspaceId, extractionId, fieldKey, JSON.stringify(value), JSON.stringify(locator || {}),
    reason ? String(reason) : null, actor || 'operator', now);
    database.run(`
      INSERT INTO audit_log(id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at)
      VALUES (?, ?, ?, 'template.value_overridden', 'template_extraction', ?, ?, ?)
    `, newId('audit'), workspaceId, actor || 'operator', extractionId,
    JSON.stringify({ fieldKey, value, locator, reason, documentId: extraction.document_id }), now);
    return {
      id,
      extractionId,
      fieldKey,
      value,
      locator,
      reason,
      actor: actor || 'operator',
      createdAt: now,
      documentId: extraction.document_id
    };
  });
}

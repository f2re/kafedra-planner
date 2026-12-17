import { clean, dateValue, fail } from './meeting-common.mjs';
import { ensureMeetingTemplateCatalog } from './meeting-template-library.mjs';

export const BUILTIN_QUESTION_EXPORT_TEMPLATES = Object.freeze([
  {
    id: 'table_summary',
    kind: 'builtin',
    templateVersionId: null,
    name: 'Сводная таблица вопросов',
    description: 'Таблица вопросов с датой, протоколом, решением, ответственным и сроком'
  },
  {
    id: 'decisions_register',
    kind: 'builtin',
    templateVersionId: null,
    name: 'Реестр решений и сроков контроля',
    description: 'Структурированный перечень принятых решений, ответственных и сроков'
  },
  {
    id: 'protocol_digest',
    kind: 'builtin',
    templateVersionId: null,
    name: 'Сборник повесток по заседаниям',
    description: 'Группировка по датам и протоколам с разделами Слушали, Обсудили и Решили'
  }
]);

function parseJson(value, fallback = {}) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseOptionalYear(yearValue) {
  if (yearValue == null || yearValue === '' || String(yearValue).trim().toLowerCase() === 'all') {
    return null;
  }
  const year = Number(yearValue);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    fail('protocol_import_year_invalid');
  }
  return year;
}

function normalizeEvidence(raw) {
  const parsed = parseJson(raw, {});
  const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
  const lastSource = sources.length ? sources[sources.length - 1] : null;
  const locator = parsed.locator || lastSource?.locator || null;
  const segments = Array.isArray(parsed.segments)
    ? parsed.segments
    : Array.isArray(locator?.segments)
      ? locator.segments
      : null;
  return {
    ...parsed,
    locator,
    segments,
    documentVersionId: parsed.documentVersionId || lastSource?.documentVersionId || null
  };
}

function openReviewsForWorkspace(database, workspaceId) {
  const rows = database.all(`
    SELECT id, source_kind, source_id, issue_code, context_json
    FROM review_items
    WHERE workspace_id = ? AND status = 'open'
  `, workspaceId);
  const byAgenda = new Set();
  const byDecision = new Set();
  const issueTextBySource = new Map();

  for (const row of rows) {
    const ctx = parseJson(row.context_json, {});
    if (ctx.agendaId) byAgenda.add(ctx.agendaId);
    if (ctx.existingAgendaId) byAgenda.add(ctx.existingAgendaId);
    if (Array.isArray(ctx.candidates)) {
      for (const candidate of ctx.candidates) {
        if (typeof candidate === 'string') byAgenda.add(candidate);
      }
    }
    if (ctx.decisionId) byDecision.add(ctx.decisionId);
    if (row.source_id && row.issue_code) {
      const list = issueTextBySource.get(row.source_id) || [];
      list.push(String(row.issue_code));
      issueTextBySource.set(row.source_id, list);
    }
  }
  return { byAgenda, byDecision, issueTextBySource };
}

function loadDecisionsMap(database, agendaIds) {
  const map = new Map();
  if (!agendaIds.length) return map;
  const chunkSize = 400;
  for (let i = 0; i < agendaIds.length; i += chunkSize) {
    const chunk = agendaIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = database.all(`
      SELECT * FROM decisions
      WHERE agenda_item_id IN (${placeholders})
      ORDER BY created_at ASC, id ASC
    `, ...chunk);
    for (const row of rows) {
      const list = map.get(row.agenda_item_id) || [];
      list.push(row);
      map.set(row.agenda_item_id, list);
    }
  }
  return map;
}

function combineDecisionFields(item, decisions) {
  const primaryText = clean(item.decision_text);
  const decisionTexts = decisions.map((d) => clean(d.text)).filter(Boolean);
  let decisionText = primaryText;
  if (!decisionText && decisionTexts.length) {
    decisionText = decisionTexts.join('\n');
  } else if (decisionText && decisionTexts.length) {
    const extra = decisionTexts.filter((text) => text !== decisionText);
    if (extra.length) decisionText = [decisionText, ...extra].join('\n');
  }

  const responsibles = [];
  const seenResp = new Set();
  for (const d of decisions) {
    const resp = clean(d.responsible_raw);
    if (resp && !seenResp.has(resp)) {
      seenResp.add(resp);
      responsibles.push(resp);
    }
  }
  const dueDates = decisions.map((d) => clean(d.due_date)).filter(Boolean).sort();

  return {
    decisionText: decisionText || null,
    responsibleRaw: responsibles.length ? responsibles.join('; ') : null,
    dueDate: dueDates[0] || null
  };
}

function itemHasReview(item, decisions, reviewIndex) {
  if (reviewIndex.byAgenda.has(item.agenda_item_id)) return true;
  for (const decision of decisions) {
    if (reviewIndex.byDecision.has(decision.id)) return true;
  }
  const sourceIssues = item.source_document_version_id
    ? reviewIndex.issueTextBySource.get(item.source_document_version_id) || []
    : [];
  for (const issueCode of sourceIssues) {
    if (issueCode.includes(item.agenda_item_id)) return true;
    for (const decision of decisions) {
      if (issueCode.includes(decision.id)) return true;
    }
  }
  return false;
}

function matchesDecisionState(row, decisionState) {
  const state = clean(decisionState) || 'all';
  if (state === 'all') return true;
  const hasDecision = Boolean(clean(row.decision_text));
  if (state === 'decided') return hasDecision;
  if (state === 'undecided') return !hasDecision;
  if (state === 'with_due_date') return Boolean(clean(row.due_date));
  if (state === 'needs_review') return Boolean(row.has_review);
  return true;
}

function matchesQuery(row, query) {
  if (!query) return true;
  return [
    row.title,
    row.heard_text,
    row.discussed_text,
    row.decision_text,
    row.responsible_raw,
    row.protocol_number,
    row.meeting_title,
    row.source_label
  ].filter(Boolean).join(' ').toLocaleLowerCase('ru-RU').includes(query);
}

/**
 * List normalized agenda questions across active meetings with filters and optional ACL predicate.
 */
export function listMeetingQuestions(database, workspaceId, filters = {}) {
  const year = parseOptionalYear(filters.year);
  const meetingId = clean(filters.meetingId);
  const from = clean(filters.from) ? dateValue(filters.from) : null;
  const to = clean(filters.to) ? dateValue(filters.to) : null;
  const query = clean(filters.q ?? filters.query)?.toLocaleLowerCase('ru-RU') || '';
  const decisionState = clean(filters.decisionState) || 'all';
  const canRead = typeof filters.canRead === 'function' ? filters.canRead : null;
  const safeLimit = Math.min(5000, Math.max(1, Number(filters.limit) || 2000));

  const params = [workspaceId];
  const whereClauses = [
    'm.workspace_id = ?',
    `(m.source_document_version_id IS NULL OR source_doc.lifecycle_status = 'active')`
  ];

  if (year !== null) {
    whereClauses.push(`(
      (m.meeting_date >= ? AND m.meeting_date < ?)
      OR (m.meeting_date IS NULL AND source_version.upload_key LIKE ?)
    )`);
    params.push(`${year}-01-01`, `${year + 1}-01-01`, `protocol-year:${year}:%`);
  }
  if (meetingId) {
    whereClauses.push('m.id = ?');
    params.push(meetingId);
  }
  if (from) {
    whereClauses.push('m.meeting_date >= ?');
    params.push(from);
  }
  if (to) {
    whereClauses.push('m.meeting_date <= ?');
    params.push(to);
  }

  const rawRows = database.all(`
    SELECT
      ai.id AS agenda_item_id,
      ai.meeting_id,
      ai.item_no,
      ai.title,
      ai.heard_text,
      ai.discussed_text,
      ai.decision_text,
      ai.evidence_json,
      ai.source_kind,
      ai.source_id,
      ai.source_label,
      ai.created_at,
      ai.updated_at,
      m.protocol_number,
      m.meeting_date,
      m.title AS meeting_title,
      m.status AS meeting_status,
      m.source_document_version_id,
      m.created_by_person_id,
      m.chairperson_person_id,
      m.secretary_person_id,
      source_version.document_id AS source_document_id,
      source_version.original_name AS source_original_name
    FROM agenda_items ai
    JOIN meetings m ON m.id = ai.meeting_id
    LEFT JOIN document_versions source_version ON source_version.id = m.source_document_version_id
    LEFT JOIN documents source_doc ON source_doc.id = source_version.document_id
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY COALESCE(m.meeting_date, '') DESC, m.created_at DESC, ai.item_no ASC, ai.created_at ASC, ai.id ASC
  `, ...params);

  const aclRows = canRead ? rawRows.filter((row) => canRead(row)) : rawRows;
  if (!aclRows.length) return [];

  const decisionsMap = loadDecisionsMap(database, aclRows.map((row) => row.agenda_item_id));
  const reviewIndex = openReviewsForWorkspace(database, workspaceId);

  const normalized = [];
  for (const row of aclRows) {
    const decisions = decisionsMap.get(row.agenda_item_id) || [];
    const combined = combineDecisionFields(row, decisions);
    const evidence = normalizeEvidence(row.evidence_json);
    const hasReview = itemHasReview(row, decisions, reviewIndex);
    const item = {
      agenda_item_id: row.agenda_item_id,
      meeting_id: row.meeting_id,
      protocol_number: row.protocol_number || null,
      meeting_date: row.meeting_date || null,
      meeting_title: row.meeting_title || 'Заседание кафедры',
      meeting_status: row.meeting_status || 'draft',
      item_no: Number(row.item_no),
      title: row.title,
      heard_text: clean(row.heard_text),
      discussed_text: clean(row.discussed_text),
      decision_text: combined.decisionText,
      responsible_raw: combined.responsibleRaw,
      due_date: combined.dueDate,
      source_kind: row.source_kind || null,
      source_id: row.source_id || null,
      source_label: row.source_label || null,
      source_document_id: row.source_document_id || null,
      source_document_version_id: row.source_document_version_id || null,
      evidence,
      has_review: hasReview
    };

    if (!matchesDecisionState(item, decisionState)) continue;
    if (!matchesQuery(item, query)) continue;
    normalized.push(item);
    if (normalized.length >= safeLimit) break;
  }

  return normalized;
}

/**
 * List distinct calendar years present in readable active meetings.
 */
export function listMeetingQuestionYears(database, workspaceId, canRead = null) {
  const rows = database.all(`
    SELECT m.id, m.meeting_date, m.source_document_version_id,
      m.created_by_person_id, m.chairperson_person_id, m.secretary_person_id,
      source_version.document_id AS source_document_id,
      source_version.upload_key
    FROM meetings m
    LEFT JOIN document_versions source_version ON source_version.id = m.source_document_version_id
    LEFT JOIN documents source_doc ON source_doc.id = source_version.document_id
    WHERE m.workspace_id = ?
      AND (m.source_document_version_id IS NULL OR source_doc.lifecycle_status = 'active')
  `, workspaceId);

  const years = new Set();
  for (const row of rows) {
    if (canRead && !canRead(row)) continue;
    const dateMatch = String(row.meeting_date || '').match(/^(20\d{2})-/u);
    if (dateMatch) {
      years.add(Number(dateMatch[1]));
      continue;
    }
    const keyMatch = String(row.upload_key || '').match(/^protocol-year:(20\d{2}):/u);
    if (keyMatch) years.add(Number(keyMatch[1]));
  }
  return [...years].sort((a, b) => b - a);
}

/**
 * List built-in presets and active uploaded DOCX templates available for question exports.
 */
export function listQuestionExportTemplates(database, workspaceId) {
  ensureMeetingTemplateCatalog(database, workspaceId);
  const customRows = database.all(`
    SELECT DISTINCT
      catalog.document_kind,
      catalog.display_name,
      catalog.version_no,
      catalog.readiness,
      catalog.is_default,
      dv.id AS version_id,
      d.id AS document_id,
      d.title,
      dv.original_name
    FROM meeting_template_catalog catalog
    JOIN documents d ON d.id = catalog.document_id
    JOIN document_versions dv ON dv.id = catalog.document_version_id
    WHERE catalog.workspace_id = ?
      AND catalog.lifecycle_status = 'active'
      AND d.lifecycle_status = 'active'
    ORDER BY catalog.is_default DESC, catalog.document_kind ASC, catalog.display_name COLLATE NOCASE ASC, catalog.version_no DESC
  `, workspaceId);

  const seenVersions = new Set();
  const customTemplates = [];
  for (const row of customRows) {
    if (seenVersions.has(row.version_id)) continue;
    seenVersions.add(row.version_id);
    const kindLabel = row.document_kind === 'extract' ? 'выписка' : 'протокол';
    const baseName = row.display_name || row.title || row.original_name || 'DOCX-шаблон';
    const versionSuffix = row.version_no ? ` · v${Number(row.version_no)}` : '';
    customTemplates.push({
      id: `custom:${row.version_id}`,
      kind: 'custom',
      templateVersionId: row.version_id,
      documentId: row.document_id,
      documentKind: row.document_kind,
      readiness: row.readiness,
      versionNo: Number(row.version_no || 1),
      isDefault: Boolean(row.is_default),
      name: `${baseName}${versionSuffix}`,
      description: `Пользовательский DOCX-шаблон (${kindLabel})`
    });
  }

  return [
    ...BUILTIN_QUESTION_EXPORT_TEMPLATES.map((item) => ({ ...item })),
    ...customTemplates
  ];
}

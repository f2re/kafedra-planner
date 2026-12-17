function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function positiveInt(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function cleanText(value, max = 600) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

export function normalizeLocator(input) {
  let raw = parseJson(input, null);
  if (!raw || typeof raw !== 'object') return {};
  // Unwrap double-wrapped protocol evidence ({ locator: { lineStart, ... }, sources: [...] })
  if (raw.locator && typeof raw.locator === 'object' && !Array.isArray(raw.locator)) {
    raw = raw.locator;
    if (raw.locator && typeof raw.locator === 'object' && !Array.isArray(raw.locator)) {
      raw = raw.locator;
    }
  }
  const locator = {};
  if (raw.kind) locator.kind = String(raw.kind);
  if (raw.blockId) locator.blockId = String(raw.blockId);
  if (raw.sheet) locator.sheet = String(raw.sheet);
  if (raw.cell) locator.cell = String(raw.cell).toUpperCase();
  if (raw.table !== undefined && raw.table !== null && raw.table !== '') {
    locator.table = /^\d+$/.test(String(raw.table)) ? Number(raw.table) : String(raw.table);
  }
  const row = positiveInt(raw.row);
  if (row) locator.row = row;
  const column = positiveInt(raw.column);
  if (column) locator.column = column;
  const paragraph = positiveInt(raw.paragraph);
  if (paragraph) locator.paragraph = paragraph;
  const page = positiveInt(raw.page);
  if (page) locator.page = page;
  const line = positiveInt(raw.line);
  if (line) locator.line = line;
  const startLine = positiveInt(raw.startLine ?? raw.lineStart);
  const endLine = positiveInt(raw.endLine ?? raw.lineEnd);
  if (startLine) locator.startLine = startLine;
  if (endLine) locator.endLine = endLine;
  else if (startLine) locator.endLine = startLine;
  if (raw.quote) locator.quote = cleanText(raw.quote, 300);
  return locator;
}

export function extractEvidence(rawEvidence, fallbackRaw = null) {
  const parsed = parseJson(rawEvidence, {});
  const locator = normalizeLocator(parsed);
  const rawExcerpt = cleanText(
    parsed?.raw
    || parsed?.rawExcerpt
    || parsed?.fields?.title?.raw
    || locator.quote
    || fallbackRaw,
    600
  );
  const fields = parsed?.fields && typeof parsed.fields === 'object' ? parsed.fields : null;
  return { locator, rawExcerpt, fields };
}

export function formatLocatorLabel(rawLocator) {
  const locator = normalizeLocator(rawLocator);
  if (!Object.keys(locator).length) return '';

  if (locator.sheet) {
    if (locator.cell) return `лист «${locator.sheet}», ячейка ${locator.cell}`;
    if (locator.row) return `лист «${locator.sheet}», строка ${locator.row}`;
    return `лист «${locator.sheet}»`;
  }

  if (locator.table !== undefined && locator.table !== null) {
    const tablePart = typeof locator.table === 'number' || /^\d+$/.test(String(locator.table))
      ? `таблица ${locator.table}`
      : String(locator.table);
    if (locator.row) return `${tablePart}, строка ${locator.row}`;
    if (locator.column) return `${tablePart}, столбец ${locator.column}`;
    return tablePart;
  }

  const startLine = locator.line || locator.startLine || null;
  const endLine = locator.endLine || startLine;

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
  if (locator.cell) return `ячейка ${locator.cell}`;
  if (locator.blockId) return 'фрагмент документа';
  return '';
}

export function buildFragmentUrl(documentId, locator = {}, rawExcerpt = null) {
  if (!documentId) return null;
  const params = new URLSearchParams();
  const cleanLocator = normalizeLocator(locator);
  if (Object.keys(cleanLocator).length) {
    params.set('locator', JSON.stringify(cleanLocator));
  }
  if (rawExcerpt) {
    params.set('raw', cleanText(rawExcerpt, 240));
  }
  const qs = params.toString();
  return `/api/documents/${encodeURIComponent(documentId)}/fragment${qs ? `?${qs}` : ''}`;
}

export function buildSourceRef({
  domainKind = null,
  domainId = null,
  parentKind = null,
  parentId = null,
  parentLabel = null,
  documentId = null,
  documentVersionId = null,
  documentTitle = null,
  locator = null,
  rawExcerpt = null,
  fields = null
} = {}) {
  const cleanLocator = normalizeLocator(locator);
  const excerpt = cleanText(rawExcerpt, 600);
  const locatorLabel = formatLocatorLabel(cleanLocator);
  if (!documentId && !documentVersionId && !parentId && !Object.keys(cleanLocator).length) {
    return null;
  }
  return {
    domainKind,
    domainId,
    parentKind,
    parentId,
    parentLabel: parentLabel || null,
    documentId: documentId || null,
    documentVersionId: documentVersionId || null,
    documentTitle: documentTitle || null,
    locator: cleanLocator,
    locatorLabel,
    rawExcerpt: excerpt,
    fields: fields && typeof fields === 'object' ? fields : null,
    fragmentUrl: documentId ? buildFragmentUrl(documentId, cleanLocator, excerpt) : null
  };
}

function directiveLabel(directive) {
  if (!directive) return null;
  if (directive.document_number) return `Распоряжение № ${directive.document_number}`;
  return directive.title || 'Распоряжение';
}

function meetingLabel(meeting) {
  if (!meeting) return null;
  if (meeting.protocol_number) return `Протокол № ${meeting.protocol_number}`;
  return meeting.title || 'Заседание';
}

export function resolveAssignmentSourceRef(database, workspaceId, assignmentOrId) {
  const assignment = typeof assignmentOrId === 'string'
    ? database.get('SELECT * FROM assignments WHERE workspace_id = ? AND id = ?', workspaceId, assignmentOrId)
    : assignmentOrId;
  if (!assignment) return null;

  if (assignment.directive_id) {
    const dir = database.get(`
      SELECT d.id, d.document_number, d.title, d.evidence_json, d.source_document_version_id,
        dv.document_id, doc.title AS document_title
      FROM directives d
      JOIN document_versions dv ON dv.id = d.source_document_version_id
      JOIN documents doc ON doc.id = dv.document_id
      WHERE d.workspace_id = ? AND d.id = ?
    `, workspaceId, assignment.directive_id);
    if (dir) {
      const own = extractEvidence(assignment.evidence_json, assignment.instruction_text || assignment.title);
      const fallback = extractEvidence(dir.evidence_json);
      const locator = Object.keys(own.locator).length ? own.locator : fallback.locator;
      return buildSourceRef({
        domainKind: 'assignment',
        domainId: assignment.id,
        parentKind: 'directive',
        parentId: dir.id,
        parentLabel: directiveLabel(dir),
        documentId: dir.document_id,
        documentVersionId: dir.source_document_version_id,
        documentTitle: dir.document_title,
        locator,
        rawExcerpt: own.rawExcerpt || assignment.instruction_text || assignment.title,
        fields: own.fields
      });
    }
  }

  const planLink = database.get(`
    SELECT p.id AS plan_id, p.title AS plan_title, p.source_document_version_id,
      pi.id AS plan_item_id, pi.title AS plan_item_title, pi.evidence_json AS plan_item_evidence_json,
      dv.document_id, doc.title AS document_title
    FROM plan_item_assignments pia
    JOIN plan_items pi ON pi.id = pia.plan_item_id
    JOIN plans p ON p.id = pi.plan_id
    LEFT JOIN document_versions dv ON dv.id = p.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE pia.assignment_id = ? AND p.workspace_id = ?
  `, assignment.id, workspaceId);

  if (planLink) {
    const own = extractEvidence(assignment.evidence_json, assignment.instruction_text || assignment.title);
    const itemEv = extractEvidence(planLink.plan_item_evidence_json, planLink.plan_item_title);
    const locator = Object.keys(own.locator).length ? own.locator : itemEv.locator;
    return buildSourceRef({
      domainKind: 'assignment',
      domainId: assignment.id,
      parentKind: 'plan',
      parentId: planLink.plan_id,
      parentLabel: planLink.plan_title || 'План работы',
      documentId: planLink.document_id || null,
      documentVersionId: planLink.source_document_version_id || null,
      documentTitle: planLink.document_title || null,
      locator,
      rawExcerpt: own.rawExcerpt || itemEv.rawExcerpt || assignment.instruction_text || assignment.title,
      fields: own.fields || itemEv.fields
    });
  }

  const own = extractEvidence(assignment.evidence_json, assignment.instruction_text || assignment.title);
  return buildSourceRef({
    domainKind: 'assignment',
    domainId: assignment.id,
    parentKind: 'assignment',
    parentId: assignment.id,
    parentLabel: assignment.title || 'Поручение',
    locator: own.locator,
    rawExcerpt: own.rawExcerpt,
    fields: own.fields
  });
}

export function resolveDirectivePointSourceRef(database, workspaceId, pointOrId, directiveRow = null) {
  const point = typeof pointOrId === 'string'
    ? database.get('SELECT * FROM assignments WHERE workspace_id = ? AND id = ?', workspaceId, pointOrId)
    : pointOrId;
  if (!point) return null;

  const directive = directiveRow || (point.directive_id ? database.get(`
    SELECT d.id, d.document_number, d.title, d.evidence_json, d.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM directives d
    JOIN document_versions dv ON dv.id = d.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, point.directive_id) : null);

  if (!directive) return resolveAssignmentSourceRef(database, workspaceId, point);

  const own = extractEvidence(point.evidence_json, point.instruction_text || point.title);
  const fallback = extractEvidence(directive.evidence_json);
  const locator = Object.keys(own.locator).length ? own.locator : fallback.locator;

  return buildSourceRef({
    domainKind: 'directive_point',
    domainId: point.id,
    parentKind: 'directive',
    parentId: directive.id,
    parentLabel: directiveLabel(directive),
    documentId: directive.source_document_id || null,
    documentVersionId: directive.source_document_version_id || null,
    documentTitle: directive.source_document_title || directive.title || null,
    locator,
    rawExcerpt: own.rawExcerpt || point.instruction_text || point.title,
    fields: own.fields
  });
}

export function resolvePlanItemSourceRef(database, workspaceId, planItemOrId, planRow = null) {
  const item = typeof planItemOrId === 'string'
    ? database.get(`
      SELECT pi.* FROM plan_items pi
      JOIN plans p ON p.id = pi.plan_id
      WHERE p.workspace_id = ? AND pi.id = ?
    `, workspaceId, planItemOrId)
    : planItemOrId;
  if (!item) return null;

  const plan = planRow || database.get(`
    SELECT p.id, p.title, p.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM plans p
    LEFT JOIN document_versions dv ON dv.id = p.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE p.workspace_id = ? AND p.id = ?
  `, workspaceId, item.plan_id);

  const ev = extractEvidence(item.evidence_json || item.evidence, item.title);
  return buildSourceRef({
    domainKind: 'plan_item',
    domainId: item.id,
    parentKind: 'plan',
    parentId: plan?.id || item.plan_id,
    parentLabel: plan?.title || 'План работы',
    documentId: plan?.source_document_id || null,
    documentVersionId: plan?.source_document_version_id || null,
    documentTitle: plan?.source_document_title || plan?.title || null,
    locator: ev.locator,
    rawExcerpt: ev.rawExcerpt || item.title,
    fields: ev.fields
  });
}

export function resolvePlanSourceRowSourceRef(database, workspaceId, sourceRow, planRow = null) {
  if (!sourceRow) return null;
  const plan = planRow || (sourceRow.plan_id ? database.get(`
    SELECT p.id, p.title, p.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM plans p
    LEFT JOIN document_versions dv ON dv.id = p.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE p.workspace_id = ? AND p.id = ?
  `, workspaceId, sourceRow.plan_id) : null);

  const locator = normalizeLocator(sourceRow.locator ?? sourceRow.locator_json);
  return buildSourceRef({
    domainKind: 'plan_source_row',
    domainId: sourceRow.id,
    parentKind: 'plan',
    parentId: plan?.id || sourceRow.plan_id || null,
    parentLabel: plan?.title || 'План работы',
    documentId: plan?.source_document_id || null,
    documentVersionId: plan?.source_document_version_id || null,
    documentTitle: plan?.source_document_title || plan?.title || null,
    locator,
    rawExcerpt: sourceRow.rawText || sourceRow.raw_text || null
  });
}

export function resolveAgendaItemSourceRef(database, workspaceId, agendaItemOrId, meetingRow = null) {
  const agenda = typeof agendaItemOrId === 'string'
    ? database.get(`
      SELECT ai.* FROM agenda_items ai
      JOIN meetings m ON m.id = ai.meeting_id
      WHERE m.workspace_id = ? AND ai.id = ?
    `, workspaceId, agendaItemOrId)
    : agendaItemOrId;
  if (!agenda) return null;

  const meeting = meetingRow || database.get(`
    SELECT m.id, m.title, m.protocol_number, m.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM meetings m
    LEFT JOIN document_versions dv ON dv.id = m.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE m.workspace_id = ? AND m.id = ?
  `, workspaceId, agenda.meeting_id);

  const parsedEv = parseJson(agenda.evidence_json || agenda.evidence, {});
  const own = extractEvidence(parsedEv, agenda.title);
  const firstSource = Array.isArray(parsedEv?.sources) ? parsedEv.sources[0] : null;
  let documentId = meeting?.source_document_id || null;
  let documentVersionId = meeting?.source_document_version_id || null;
  let documentTitle = meeting?.source_document_title || null;

  if (firstSource?.documentVersionId && firstSource.documentVersionId !== documentVersionId) {
    const srcDoc = database.get(`
      SELECT dv.document_id, doc.title AS document_title
      FROM document_versions dv
      JOIN documents doc ON doc.id = dv.document_id
      WHERE dv.id = ? AND doc.workspace_id = ?
    `, firstSource.documentVersionId, workspaceId);
    if (srcDoc) {
      documentId = srcDoc.document_id;
      documentVersionId = firstSource.documentVersionId;
      documentTitle = srcDoc.document_title;
    }
  }

  return buildSourceRef({
    domainKind: 'agenda_item',
    domainId: agenda.id,
    parentKind: 'meeting',
    parentId: meeting?.id || agenda.meeting_id,
    parentLabel: meetingLabel(meeting),
    documentId,
    documentVersionId,
    documentTitle,
    locator: own.locator,
    rawExcerpt: own.rawExcerpt || agenda.title,
    fields: own.fields
  });
}

export function resolveDecisionSourceRef(database, workspaceId, decisionOrId, agendaItemRow = null, meetingRow = null) {
  const decision = typeof decisionOrId === 'string'
    ? database.get(`
      SELECT d.* FROM decisions d
      JOIN agenda_items ai ON ai.id = d.agenda_item_id
      JOIN meetings m ON m.id = ai.meeting_id
      WHERE m.workspace_id = ? AND d.id = ?
    `, workspaceId, decisionOrId)
    : decisionOrId;
  if (!decision) return null;

  const agenda = agendaItemRow || database.get('SELECT * FROM agenda_items WHERE id = ?', decision.agenda_item_id);
  const meeting = meetingRow || (agenda ? database.get(`
    SELECT m.id, m.title, m.protocol_number, m.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM meetings m
    LEFT JOIN document_versions dv ON dv.id = m.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE m.workspace_id = ? AND m.id = ?
  `, workspaceId, agenda.meeting_id) : null);

  const own = extractEvidence(decision.evidence_json || decision.evidence, decision.text);
  const agendaEv = agenda ? extractEvidence(agenda.evidence_json || agenda.evidence, agenda.title) : { locator: {} };
  const locator = Object.keys(own.locator).length ? own.locator : agendaEv.locator;

  return buildSourceRef({
    domainKind: 'decision',
    domainId: decision.id,
    parentKind: 'meeting',
    parentId: meeting?.id || agenda?.meeting_id || null,
    parentLabel: meetingLabel(meeting),
    documentId: meeting?.source_document_id || null,
    documentVersionId: meeting?.source_document_version_id || null,
    documentTitle: meeting?.source_document_title || null,
    locator,
    rawExcerpt: own.rawExcerpt || decision.text,
    fields: own.fields
  });
}

export function resolveCalendarItemSourceRef(database, workspaceId, calendarItemOrId) {
  const item = typeof calendarItemOrId === 'string'
    ? database.get('SELECT * FROM calendar_items WHERE workspace_id = ? AND id = ?', workspaceId, calendarItemOrId)
    : calendarItemOrId;
  if (!item) return null;

  if (item.source_kind === 'plan_item') {
    const ref = resolvePlanItemSourceRef(database, workspaceId, item.source_id);
    if (ref) {
      if (!ref.documentId && item.origin_document_id) {
        const doc = database.get('SELECT id, title, current_version_id FROM documents WHERE workspace_id = ? AND id = ?', workspaceId, item.origin_document_id);
        return buildSourceRef({
          ...ref,
          documentId: doc?.id || item.origin_document_id,
          documentVersionId: doc?.current_version_id || null,
          documentTitle: doc?.title || null,
          locator: Object.keys(ref.locator || {}).length ? ref.locator : normalizeLocator(item.origin_locator_json)
        });
      }
      return ref;
    }
  }

  if (item.source_kind === 'assignment') {
    const ref = resolveAssignmentSourceRef(database, workspaceId, item.source_id);
    if (ref) return ref;
  }

  if (item.source_kind === 'meeting') {
    const meeting = database.get(`
      SELECT m.id, m.title, m.protocol_number, m.evidence_json, m.source_document_version_id,
        dv.document_id AS source_document_id, doc.title AS source_document_title
      FROM meetings m
      LEFT JOIN document_versions dv ON dv.id = m.source_document_version_id
      LEFT JOIN documents doc ON doc.id = dv.document_id
      WHERE m.workspace_id = ? AND m.id = ?
    `, workspaceId, item.source_id);
    if (meeting) {
      const ev = extractEvidence(meeting.evidence_json, meeting.title);
      return buildSourceRef({
        domainKind: 'meeting',
        domainId: meeting.id,
        parentKind: 'meeting',
        parentId: meeting.id,
        parentLabel: meetingLabel(meeting),
        documentId: meeting.source_document_id || null,
        documentVersionId: meeting.source_document_version_id || null,
        documentTitle: meeting.source_document_title || null,
        locator: ev.locator,
        rawExcerpt: ev.rawExcerpt || meeting.title,
        fields: ev.fields
      });
    }
  }

  if (item.source_kind === 'decision') {
    const ref = resolveDecisionSourceRef(database, workspaceId, item.source_id);
    if (ref) return ref;
  }

  if (item.source_kind === 'agenda_item') {
    const ref = resolveAgendaItemSourceRef(database, workspaceId, item.source_id);
    if (ref) return ref;
  }

  if (item.source_kind === 'directive') {
    const dir = database.get(`
      SELECT d.id, d.document_number, d.title, d.evidence_json, d.source_document_version_id,
        dv.document_id, doc.title AS document_title
      FROM directives d
      JOIN document_versions dv ON dv.id = d.source_document_version_id
      JOIN documents doc ON doc.id = dv.document_id
      WHERE d.workspace_id = ? AND d.id = ?
    `, workspaceId, item.source_id);
    if (dir) {
      const ev = extractEvidence(dir.evidence_json, dir.title);
      return buildSourceRef({
        domainKind: 'directive',
        domainId: dir.id,
        parentKind: 'directive',
        parentId: dir.id,
        parentLabel: directiveLabel(dir),
        documentId: dir.document_id,
        documentVersionId: dir.source_document_version_id,
        documentTitle: dir.document_title,
        locator: ev.locator,
        rawExcerpt: ev.rawExcerpt || dir.title,
        fields: ev.fields
      });
    }
  }

  if (item.source_kind === 'periodic_task' || item.source_kind === 'periodic_task_plan') {
    const task = database.get('SELECT id, title, period_key, description, expected_result FROM periodic_tasks WHERE workspace_id = ? AND id = ?', workspaceId, item.source_id);
    return buildSourceRef({
      domainKind: 'periodic_task',
      domainId: item.source_id,
      parentKind: 'periodic_task',
      parentId: item.source_id,
      parentLabel: task?.period_key ? `Периодическая задача · ${task.period_key}` : 'Периодическая задача',
      locator: {},
      rawExcerpt: task?.expected_result || task?.description || task?.title || item.title
    });
  }

  if (item.source_kind === 'document' || item.source_kind === 'document_version') {
    const doc = item.source_kind === 'document'
      ? database.get('SELECT id, title, current_version_id FROM documents WHERE workspace_id = ? AND id = ?', workspaceId, item.source_id)
      : database.get(`
          SELECT d.id, d.title, dv.id AS current_version_id
          FROM document_versions dv JOIN documents d ON d.id = dv.document_id
          WHERE d.workspace_id = ? AND dv.id = ?
        `, workspaceId, item.source_id);
    if (doc) {
      return buildSourceRef({
        domainKind: item.source_kind,
        domainId: item.source_id,
        parentKind: 'document',
        parentId: doc.id,
        parentLabel: doc.title,
        documentId: doc.id,
        documentVersionId: doc.current_version_id,
        documentTitle: doc.title,
        locator: normalizeLocator(item.origin_locator_json),
        rawExcerpt: item.description || item.title
      });
    }
  }

  return buildSourceRef({
    domainKind: 'calendar_item',
    domainId: item.id,
    parentKind: item.source_kind === 'manual' ? 'manual' : (item.origin_kind || item.source_kind || 'manual'),
    parentId: item.origin_id || item.source_id || item.id,
    parentLabel: item.source_kind === 'manual' ? 'Создано вручную' : (item.origin_label || item.title),
    documentId: item.origin_document_id || null,
    locator: normalizeLocator(item.origin_locator_json),
    rawExcerpt: item.description || item.title
  });
}

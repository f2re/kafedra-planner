import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { assignmentAccess, resolveObjectAccess } from '../../access-control/src/service.mjs';
import { updateAssignmentResponsibility } from '../../work-management/src/responsibility.mjs';
import { suggestDirectivePoint } from '../../ai/src/directive-point.mjs';
import { loadLlmSettings } from '../../ai/src/llm-config-store.mjs';
import { assignmentTitle } from '../../work-management/src/extractor.mjs';
import { resolveDirectivePointSourceRef } from '../../storage/src/source-links.mjs';
import { reindexDirective, reindexInstruction } from './search-index.mjs';

const fields = ['relevance', 'dueDate', 'executorPersonId', 'controllerPersonId', 'instructionText'];
const decisionValues = [null, 'ours', 'not_ours', 'unimportant'];

function directory(db, ws) {
  return db.all(`SELECT id, display_name AS displayName FROM people
    WHERE workspace_id = ? AND status = 'active' ORDER BY display_name`, ws);
}

function rights(db, ws, context, directiveId) {
  if (!context?.enabled || context.role === 'admin') return { edit: true, control: true, direct: true };
  const access = resolveObjectAccess(db, ws, context, 'directive', directiveId, 'edit');
  // A role inherited through one assignment cannot grant control over its siblings.
  return {
    edit: access.allowed,
    control: access.allowed && ['owner', 'controller'].includes(access.role),
    direct: ['policy_owner', 'explicit_grant'].includes(access.reason)
  };
}

function pointRights(db, ws, context, scope, id) {
  if (!scope.edit) return { canEdit: false, canControl: false };
  if (scope.direct) return { canEdit: true, canControl: scope.control };
  const access = assignmentAccess(db, ws, context, id, 'edit');
  return { canEdit: access.allowed, canControl: scope.control && access.role === 'controller' };
}

// Reuse the same per-point policy when reviewing a group of active instructions.
export function createPointControlCheck(db, ws, context, directiveId) {
  const scope = rights(db, ws, context, directiveId);
  return id => pointRights(db, ws, context, scope, id).canControl;
}

export function directivePoints(db, ws, directiveId, id = null) {
  const directiveHeader = db.get(`
    SELECT d.id, d.document_number, d.title, d.evidence_json, d.source_document_version_id,
      dv.document_id AS source_document_id, doc.title AS source_document_title
    FROM directives d
    JOIN document_versions dv ON dv.id = d.source_document_version_id
    LEFT JOIN documents doc ON doc.id = dv.document_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, ws, directiveId);
  return db.all(`
    SELECT a.id, a.source_item_no, a.title, a.instruction_text, a.due_date, a.starts_at, a.status,
      a.directive_relevance, a.report_required, a.updated_at, a.direction, a.evidence_json, d.issued_at,
      e.person_id AS executorPersonId, COALESCE(ep.display_name, e.executor_raw) AS executorName,
      c.person_id AS controllerPersonId, COALESCE(cp.display_name, c.executor_raw) AS controllerName,
      (SELECT COUNT(*) FROM assignment_evidence ae WHERE ae.assignment_id = a.id) AS report_count
    FROM assignments a JOIN directives d ON d.id = a.directive_id AND d.workspace_id = a.workspace_id
    LEFT JOIN assignment_executors e ON e.assignment_id = a.id AND e.role = 'executor'
    LEFT JOIN people ep ON ep.id = e.person_id AND ep.workspace_id = a.workspace_id
    LEFT JOIN assignment_executors c ON c.assignment_id = a.id AND c.role = 'controller'
    LEFT JOIN people cp ON cp.id = c.person_id AND cp.workspace_id = a.workspace_id
    WHERE a.workspace_id = ? AND a.directive_id = ? ${id ? 'AND a.id = ?' : ''}
    ORDER BY CASE WHEN a.source_item_no GLOB '[0-9]*' THEN CAST(a.source_item_no AS INTEGER) ELSE 999999 END, a.created_at, a.rowid
  `, ws, directiveId, ...(id ? [id] : [])).map((row) => ({
    ...row,
    revision: createHash('sha256').update(JSON.stringify(row)).digest('hex'),
    source_ref: resolveDirectivePointSourceRef(db, ws, { ...row, directive_id: directiveId }, directiveHeader)
  }));
}

export function withPointAccess(db, ws, context, item) {
  const scope = rights(db, ws, context, item.id);
  if (item.status !== 'active' || item.source_lifecycle_status !== 'active') scope.edit = false;
  const readable = item.assignments.filter(point => scope.direct || assignmentAccess(db, ws, context, point.id).allowed);
  const visible = new Set(readable.map(point => point.id));
  const materials = item.materials.filter(material => !material.assignment_id || visible.has(material.assignment_id));
  const assignments = readable.map((point) => ({
    ...point, ...pointRights(db, ws, context, scope, point.id)
  }));
  return { ...item, assignments, materials, material_count: materials.length, canEdit: scope.edit,
    people: assignments.some(point => point.canEdit) ? directory(db, ws) : [] };
}

function currentPoint(db, ws, context, directiveId, id) {
  const state = db.get(`SELECT d.status, doc.lifecycle_status FROM directives d
    JOIN document_versions dv ON dv.id = d.source_document_version_id JOIN documents doc ON doc.id = dv.document_id
    WHERE d.workspace_id = ? AND d.id = ?`, ws, directiveId);
  if (state && (state.status !== 'active' || state.lifecycle_status !== 'active')) {
    throw new AppError('directive_inactive', 'Распоряжение больше не в работе.', 409);
  }
  const point = directivePoints(db, ws, directiveId, id)[0];
  if (!point) throw new AppError('point_not_found', 'В распоряжении нет такого пункта.', 404);
  const permissions = pointRights(db, ws, context, rights(db, ws, context, directiveId), id);
  if (!permissions.canEdit) throw new AppError('point_access', 'Нет права изменять этот пункт.', 403);
  return { ...point, ...permissions };
}

// The audit is a record of explicit edits, not a corpus of comments or prompts.
// Use current values only if that particular field was actually changed by a human.
function examplesFor(db, ws, context, pointId) {
  const rows = db.all(`
    SELECT a.id, a.directive_id, a.instruction_text AS text, d.issued_at AS issuedAt, a.direction,
      a.directive_relevance AS relevance,
      CASE WHEN MAX(l.action = 'directive.point_changed' AND json_extract(l.details_json,'$.dueChanged') = 1)
        THEN a.due_date END AS dueDate,
      CASE WHEN MAX(l.action = 'assignment.responsibility_changed' AND
          json_extract(l.details_json,'$.before.executor.person_id') IS NOT json_extract(l.details_json,'$.after.executor.person_id'))
        THEN e.person_id END AS executorPersonId,
      CASE WHEN MAX(l.action = 'assignment.responsibility_changed' AND
          json_extract(l.details_json,'$.before.controller.person_id') IS NOT json_extract(l.details_json,'$.after.controller.person_id'))
        THEN c.person_id END AS controllerPersonId
    FROM audit_log l
    JOIN assignments a ON a.id = l.subject_id AND a.workspace_id = l.workspace_id
    JOIN directives d ON d.id = a.directive_id AND d.workspace_id = a.workspace_id
    JOIN document_versions dv ON dv.id = d.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id AND doc.workspace_id = a.workspace_id
    LEFT JOIN assignment_executors e ON e.assignment_id = a.id AND e.role = 'executor'
    LEFT JOIN assignment_executors c ON c.assignment_id = a.id AND c.role = 'controller'
    WHERE l.workspace_id = ? AND l.subject_kind = 'assignment'
      AND l.action IN ('assignment.responsibility_changed', 'directive.point_changed')
      AND a.id <> ? AND d.status = 'active' AND doc.lifecycle_status = 'active' AND json_valid(l.details_json)
      AND json_extract(l.details_json, '$.specialtyApproval') IS NOT 1
    GROUP BY a.id ORDER BY MAX(l.created_at) DESC LIMIT 500
  `, ws, pointId);
  if (!context?.enabled || context.role === 'admin') return rows;
  const scopes = new Map();
  return rows.filter((row) => {
    if (!scopes.has(row.directive_id)) scopes.set(row.directive_id, rights(db, ws, context, row.directive_id));
    const scope = scopes.get(row.directive_id);
    return scope.edit && (scope.direct || assignmentAccess(db, ws, context, row.id).allowed);
  });
}

export async function pointSuggestion(db, ws, context, directiveId, id, config, signal) {
  const point = currentPoint(db, ws, context, directiveId, id);
  if (point.directive_relevance && point.directive_relevance !== 'ours') {
    throw new AppError('point_hidden', 'Пункт уже скрыт.', 409);
  }
  const suggestion = await suggestDirectivePoint({
    point: {
      text: point.instruction_text, direction: point.direction, issuedAt: point.issued_at,
      dueDate: point.due_date, executorPersonId: point.executorPersonId,
      controllerPersonId: point.controllerPersonId, relevance: point.directive_relevance
    },
    people: directory(db, ws), examples: examplesFor(db, ws, context, id),
    config: { ...config, ...loadLlmSettings(config.dataDir, config) }, signal
  });
  const latest = currentPoint(db, ws, context, directiveId, id);
  assertRevision(latest, point.revision);
  return { suggestion, revision: point.revision };
}

function assertRevision(point, revision) {
  if (revision !== point.revision) {
    throw new AppError('point_changed', 'Пункт изменился. Откройте распоряжение заново.', 409);
  }
}

function setDeadline(db, ws, point, date, now) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date)
    || !Number.isFinite(Date.parse(date)) || !new Date(date).toISOString().startsWith(date)) {
    throw new AppError('point_date_invalid', 'Укажите существующую дату.', 400);
  }
  db.run('UPDATE assignments SET due_date = ? WHERE id = ? AND workspace_id = ?', date, point.id, ws);
  const updated = db.run(`UPDATE calendar_items SET starts_at = ?, revision = revision + 1, updated_at = ?
    WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?`, date, now, ws, point.id);
  if (!updated.changes) {
    db.run(`INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at,
      all_day, category, importance, status, description, item_kind, reminder_minutes, completed_at, revision, created_at, updated_at)
      SELECT ?, workspace_id, 'assignment', id, title, due_date, 1,
        CASE WHEN direction IN ('science','education') THEN direction ELSE 'organizational' END,
        priority, status, instruction_text, 'task', 10080, completed_at, 1, ?, ?
      FROM assignments WHERE workspace_id = ? AND id = ?`, newId('cal'), now, now, ws, point.id);
  }
  db.run(`DELETE FROM entity_facets WHERE workspace_id = ? AND source_kind = 'assignment'
    AND source_id = ? AND facet_name = 'date'`, ws, point.id);
  db.run(`INSERT INTO entity_facets(id, workspace_id, source_kind, source_id, facet_name, date_value, created_at)
    VALUES (?, ?, 'assignment', ?, 'date', ?, ?)`, newId('facet'), ws, point.id, date, now);
  db.run(`UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution_json = ?
    WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?
      AND issue_code = 'due_date_missing' AND status = 'open'`, now, JSON.stringify({ dueDate: date }), ws, point.id);
}

export function updatePoint(db, ws, context, directiveId, id, body) {
  if (!body || typeof body !== 'object' || !fields.some((key) => Object.hasOwn(body, key))
      || Object.keys(body).some((key) => key !== 'revision' && !fields.includes(key))) {
    throw new AppError('point_fields_invalid', 'Укажите изменения пункта.', 400);
  }
  return db.transaction(() => {
    const point = currentPoint(db, ws, context, directiveId, id);
    assertRevision(point, body.revision);
    if (!point.canControl && fields.slice(1).some((key) => Object.hasOwn(body, key))) {
      throw new AppError('point_control', 'Нет права менять текст, ответственных и срок.', 403);
    }
    const now = new Date().toISOString();
    const actorPersonId = context?.personId || null;
    const relevance = Object.hasOwn(body, 'relevance') ? body.relevance : point.directive_relevance;
    if (!decisionValues.includes(relevance)) throw new AppError('point_relevance_invalid', 'Неизвестная отметка.', 400);
    const roles = {};
    for (const key of ['executorPersonId', 'controllerPersonId']) {
      if (!Object.hasOwn(body, key)) continue;
      if (body[key] !== null && (typeof body[key] !== 'string' || !body[key])) {
        throw new AppError('point_person_invalid', 'Выберите сотрудника из справочника.', 400);
      }
      if (body[key] !== point[key]) roles[key] = body[key];
    }
    const dueChanged = Object.hasOwn(body, 'dueDate') && body.dueDate !== point.due_date;
    const peopleChanged = Object.keys(roles).length > 0;
    const textChanged = Object.hasOwn(body, 'instructionText') && body.instructionText !== point.instruction_text;
    if (!dueChanged && !peopleChanged && !textChanged && relevance === point.directive_relevance) return point;
    if (textChanged) {
      if (typeof body.instructionText !== 'string' || !body.instructionText.trim()) {
        throw new AppError('point_text_invalid', 'Введите текст пункта.', 400);
      }
      const text = body.instructionText.trim();
      const title = assignmentTitle(text);
      db.run('UPDATE assignments SET title = ?, instruction_text = ? WHERE workspace_id = ? AND id = ?', title, text, ws, id);
      db.run(`UPDATE calendar_items SET title = ?, description = ?, revision = revision + ?, updated_at = ?
        WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?`, title, text, dueChanged ? 0 : 1, now, ws, id);
      db.run(`UPDATE review_items SET explanation = ? WHERE workspace_id = ? AND source_kind = 'assignment'
        AND source_id = ? AND status = 'open' AND explanation = ?`, text, ws, id, point.instruction_text);
      reindexInstruction(db, ws, point, title, text);
      reindexDirective(db, ws, directiveId);
    }
    if (dueChanged) setDeadline(db, ws, point, body.dueDate, now);
    if (peopleChanged) {
      try {
        updateAssignmentResponsibility(db, ws, id, { ...roles, reason: 'Изменено в пункте распоряжения' },
          { actorPersonId, partial: true, now });
      } catch (error) {
        if (error.message !== 'responsibility_person_invalid') throw error;
        throw new AppError('point_person_invalid', 'Сотрудник больше недоступен.', 400);
      }
    }
    db.run('UPDATE assignments SET directive_relevance = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      relevance, now, id, ws);
    const details = { before: point.directive_relevance, relevance, dueChanged,
      ...(textChanged ? { previousText: point.instruction_text, instructionText: body.instructionText.trim() } : {}),
      ...(dueChanged ? { previousDueDate: point.due_date, dueDate: body.dueDate } : {}) };
    db.run(`INSERT INTO audit_log(id,workspace_id,actor,action,subject_kind,subject_id,details_json,created_at)
      VALUES (?,?,?,'directive.point_changed','assignment',?,?,?)`,
    newId('audit'), ws, actorPersonId ? 'person:' + actorPersonId : 'operator', id, JSON.stringify(details), now);
    const result = directivePoints(db, ws, directiveId, id)[0];
    return { ...result, ...pointRights(db, ws, context, rights(db, ws, context, directiveId), id) };
  });
}

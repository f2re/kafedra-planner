import { createHash } from 'node:crypto';
import { assignmentAccess } from '../../access-control/src/service.mjs';
import { listManagedPeople, requireRole } from '../../auth/src/policy.mjs';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { createPointControlCheck } from '../../directive-archive/src/points.mjs';
import { reportingEdgesSql } from '../../organization/src/hierarchy.mjs';
import { resolvePlanAccess } from '../../plans/src/access.mjs';
import { applyPlanItemExecution } from '../../plans/src/manual.mjs';
import { activePlanSql, visibleItemSql } from '../../plans/src/visibility.mjs';
import { classifyDirection } from './extractor.mjs';
import { updateAssignmentResponsibility } from './responsibility.mjs';
import { visibleAssignmentSql } from './visibility.mjs';

function specialists(db, ws, auth, config) {
  requireRole(auth, ['admin', 'manager']);
  if (auth.enabled && (auth.workspaceId !== ws || !db.get(`SELECT 1 FROM auth_accounts a
    JOIN people p ON p.id = a.person_id AND p.workspace_id = a.workspace_id
    WHERE a.workspace_id = ? AND a.id = ? AND a.person_id = ? AND a.role = ?
      AND a.is_active = 1 AND p.status = 'active'`, ws, auth.accountId, auth.personId, auth.role))) {
    throw new AppError('specialty_access', 'Нет права согласовывать назначения.', 403);
  }
  const team = auth.role === 'manager'
    ? new Set(listManagedPeople(db, ws, auth.personId).map(person => person.id)) : null;
  const needsAccount = auth.enabled && config.authMode === 'accounts';
  const rows = db.all(`WITH edges AS (${reportingEdgesSql})
    SELECT p.id, p.display_name AS displayName, s.direction, s.created_at,
      CASE WHEN ? OR (ma.is_active = 1 AND ma.role IN ('manager','admin')) THEN manager.id END AS managerId
    FROM person_specializations s JOIN people p ON p.id = s.person_id
    LEFT JOIN edges e ON e.person_id = p.id AND date('now') BETWEEN e.valid_from AND e.valid_to
    LEFT JOIN people manager ON manager.id = e.manager_id AND manager.workspace_id = p.workspace_id
      AND manager.status = 'active'
    LEFT JOIN auth_accounts ma ON ma.person_id = manager.id AND ma.workspace_id = p.workspace_id
    LEFT JOIN auth_accounts a ON a.person_id = p.id AND a.workspace_id = p.workspace_id
    WHERE p.workspace_id = ? AND p.status = 'active' AND coalesce(a.is_active, ?) = 1
    ORDER BY p.display_name, p.id`, ws, ws, needsAccount ? 0 : 1, ws, needsAccount ? 0 : 1);
  return Map.groupBy(rows.filter(row => !team || team.has(row.id)), row => row.direction);
}

// A department or job title can be resolved by a human. A name, even an
// unmatched one, must stay in the existing personnel review instead.
function canSuggest(row) {
  const raw = row.responsibleRaw?.trim();
  const instruction = row.text.split(/(?:соисполнител|контролирующ|контроль\s+за\s+исполнением)/iu, 1)[0];
  if (/(?:\p{Lu}\.\s*\p{Lu}\.|\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+)/u.test(instruction)) return false;
  if (!raw || /^[—–-]$/u.test(raw)) return true;
  return /^(?:(?:все|всем|учебный|научный|учёный|ученый)\s+)?(?:кафедр|подразделени|отдел|деканат|институт|управлени|руководител|начальник|заведующ|заместител|председател|преподавател|сотрудник|куратор|лаборатори|факультет|секретар|специалист|инженер|методист)/iu.test(raw)
    && !/(?:\p{Lu}\.|\s\p{Lu}\p{Ll}|[,;])/u.test(raw);
}

function routingDirection(row) {
  if (row.direction !== 'organizational' || row.directionEdited) return row.direction;
  // Older imports and plans use organizational as a catch-all. A missing
  // classification alone is never a reason to route work to a person.
  const text = row.directionLabel || row.text;
  const direction = classifyDirection(text);
  if (direction !== 'organizational') return direction;
  return /организационн|совещани|заседани|протокол|расписани/iu.test(text) ? direction : null;
}

function unassigned(db, ws, ids) {
  const params = ids ? [ws, JSON.stringify(ids)] : [ws];
  const points = db.all(`SELECT 'assignment' AS kind, a.id, a.title, a.instruction_text AS text,
      a.source_item_no AS itemNo, d.id AS sourceId, d.title AS sourceTitle,
      d.source_document_version_id AS versionId, a.due_date AS dueDate, a.direction, a.updated_at,
      (SELECT group_concat(executor_raw, ', ') FROM assignment_executors
        WHERE assignment_id = a.id AND role = 'executor') AS responsibleRaw
    FROM assignments a JOIN directives d ON d.id = a.directive_id AND d.workspace_id = a.workspace_id
    JOIN document_versions dv ON dv.id = d.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id AND doc.workspace_id = a.workspace_id
    WHERE a.workspace_id = ? ${ids ? 'AND a.id IN (SELECT value FROM json_each(?))' : ''}
      AND d.status = 'active' AND doc.lifecycle_status = 'active' AND ${visibleAssignmentSql}
      AND a.status IN ('open', 'overdue') AND a.completed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM assignment_executors
        WHERE assignment_id = a.id AND role = 'executor' AND person_id IS NOT NULL)
      AND a.id NOT IN (SELECT l.subject_id FROM audit_log l WHERE l.workspace_id = ?
        AND l.subject_kind = 'assignment' AND l.subject_id IS NOT NULL AND l.action = 'assignment.responsibility_changed'
        AND CASE WHEN json_valid(l.details_json)
          THEN json_extract(l.details_json, '$.before.executor') IS NOT json_extract(l.details_json, '$.after.executor')
          ELSE 1 END)`,
  ...params, ws);

  const items = db.all(`SELECT 'plan_item' AS kind, pi.id, pi.title,
      pi.title || ' ' || coalesce(pi.description, '') AS text, pi.item_no AS itemNo,
      p.id AS sourceId, p.title AS sourceTitle, p.source_document_version_id AS versionId,
      coalesce(pi.due_date, pi.starts_at) AS dueDate, pi.direction, pi.updated_at,
      pi.responsible_raw AS responsibleRaw,
      pi.id IN (SELECT l.subject_id FROM audit_log l WHERE l.workspace_id = ?
        AND l.subject_kind = 'plan_item' AND l.action = 'plan.item.corrected'
        AND CASE WHEN json_valid(l.details_json)
          THEN json_extract(l.details_json, '$.previous.direction') IS NOT json_extract(l.details_json, '$.current.direction')
          ELSE 1 END) AS directionEdited,
      CASE WHEN json_valid(pi.evidence_json) THEN json_extract(pi.evidence_json, '$.fields.direction.raw') END AS directionLabel
    FROM plan_items pi JOIN plans p ON p.id = pi.plan_id
    WHERE p.workspace_id = ? ${ids ? 'AND pi.id IN (SELECT value FROM json_each(?))' : ''}
      AND p.origin_kind = 'document' AND p.plan_kind <> 'personal' AND ${activePlanSql} AND ${visibleItemSql}
      AND pi.origin_kind = 'extracted' AND pi.created_by_person_id IS NULL AND pi.status = 'planned'
      AND pi.execution_mode = 'track' AND pi.responsible_person_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM plan_item_assignments WHERE plan_item_id = pi.id)
      AND pi.id NOT IN (SELECT l.subject_id FROM audit_log l WHERE l.workspace_id = ?
        AND l.subject_kind = 'plan_item' AND l.action = 'plan.item.corrected' AND l.subject_id IS NOT NULL
        AND CASE WHEN json_valid(l.details_json)
          THEN json_extract(l.details_json, '$.previous.responsible_raw') IS NOT json_extract(l.details_json, '$.current.responsible_raw')
          ELSE 1 END)`,
  ws, ...params, ws);
  return [...points, ...items];
}

function proposals(db, ws, auth, groups, ids = null) {
  if (!groups.size) return [];
  const scopes = new Map();
  const result = [];
  for (const row of unassigned(db, ws, ids)) {
    const direction = routingDirection(row);
    const matches = groups.get(direction);
    if (!matches || !canSuggest(row)) continue;
    const scope = row.kind + ':' + row.sourceId;
    if (!scopes.has(scope)) {
      if (row.kind === 'assignment') scopes.set(scope, createPointControlCheck(db, ws, auth, row.sourceId));
      else {
        const allowed = resolvePlanAccess(db, ws, auth, row.sourceId, 'control').allowed;
        scopes.set(scope, () => allowed);
      }
    }
    if (!scopes.get(scope)(row.id)) continue;
    const { kind, id, title, itemNo, sourceId, sourceTitle, dueDate, responsibleRaw } = row;
    result.push({
      kind, id, title, itemNo, sourceId, sourceTitle, dueDate, responsibleRaw, direction, sourceDirection: row.direction,
      candidates: matches.map(({ id, displayName }) => ({ id, displayName })),
      revision: createHash('sha256').update(JSON.stringify([row, direction, matches])).digest('hex')
    });
  }
  return result;
}

export function listSpecialtyProposals(db, ws, auth, config) {
  return db.transaction(() => proposals(db, ws, auth, specialists(db, ws, auth, config))
    .sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999')
      || a.sourceTitle.localeCompare(b.sourceTitle, 'ru') || a.id.localeCompare(b.id)), 'DEFERRED');
}

function approve(db, ws, auth, item, person) {
  const now = new Date().toISOString();
  const actor = auth.personId;
  let assignmentId = item.id;
  if (item.kind === 'assignment') {
    updateAssignmentResponsibility(db, ws, item.id, {
      executorPersonId: person.id, reason: 'Подтверждено назначение по специализации'
    }, { actorPersonId: actor, partial: true, specialtyApproval: true, now });
    db.run('UPDATE assignments SET updated_at = ? WHERE workspace_id = ? AND id = ?', now, ws, item.id);
  } else {
    // Keep responsible_raw and the extracted evidence exactly as imported.
    db.run('UPDATE plan_items SET responsible_person_id = ? WHERE id = ?', person.id, item.id);
    assignmentId = applyPlanItemExecution(db, ws, item.id, {
      executionMode: 'assigned', responsiblePersonId: person.id, controllerPersonId: person.managerId
    }, actor, now);
  }
  // Carry a confirmed fallback classification onto the working task, but
  // preserve the original plan item and any manually edited calendar entry.
  if (item.sourceDirection !== item.direction) {
    db.run('UPDATE assignments SET direction = ? WHERE workspace_id = ? AND id = ?', item.direction, ws, assignmentId);
    db.run(`UPDATE entity_facets SET text_value = ?, normalized_value = ? WHERE workspace_id = ?
      AND source_kind = 'assignment' AND source_id = ? AND facet_name = 'direction'`,
    item.direction, item.direction, ws, assignmentId);
    if (['education', 'science', 'everyday'].includes(item.direction)) {
      db.run(`UPDATE calendar_items SET category = ?, revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND source_kind = ? AND source_id = ?
          AND category = 'organizational' AND revision = 1`, item.direction, now, ws, item.kind, item.id);
    }
  }
  db.run(`INSERT INTO audit_log(id,workspace_id,actor,action,subject_kind,subject_id,details_json,created_at)
    VALUES (?,?,?,'assignment.specialty_approved',?,?,?,?)`, newId('audit'), ws,
  actor ? 'person:' + actor : 'operator', item.kind, item.id, JSON.stringify({
    assignmentId, actorPersonId: actor, personId: person.id, direction: item.direction,
    sourceId: item.sourceId, sourceDirection: item.sourceDirection, responsibleRaw: item.responsibleRaw, revision: item.revision
  }), now);
  return assignmentId;
}

function previousApproval(db, ws, auth, request, groups) {
  const saved = db.get(`SELECT a.id, json_extract(l.details_json, '$.direction') AS direction FROM audit_log l
    JOIN assignments a ON a.workspace_id = l.workspace_id AND a.id = json_extract(l.details_json, '$.assignmentId')
    JOIN assignment_executors e ON e.assignment_id = a.id AND e.role = 'executor' AND e.person_id = ?
    WHERE l.workspace_id = ? AND l.subject_kind = ? AND l.subject_id = ?
      AND l.action = 'assignment.specialty_approved' AND ${visibleAssignmentSql}
      AND json_extract(l.details_json, '$.actorPersonId') IS ?
      AND json_extract(l.details_json, '$.revision') = ? AND json_extract(l.details_json, '$.personId') = e.person_id`,
  request.personId, ws, request.kind, request.id, auth.personId, request.revision);
  if (!groups.get(saved?.direction)?.some(p => p.id === request.personId)) return null;
  return assignmentAccess(db, ws, auth, saved.id, 'control').allowed ? saved.id : null;
}

export function approveSpecialtyProposals(db, ws, auth, config, requests) {
  if (!Array.isArray(requests) || !requests.length || requests.length > 500) {
    throw new AppError('specialty_batch', 'Выберите от 1 до 500 поручений.');
  }
  return db.transaction(() => {
    // The write lock covers candidate, hierarchy, ACL and revision revalidation.
    // A savepoint per decision keeps siblings usable after a local error.
    const groups = specialists(db, ws, auth, config);
    const ids = requests.map(r => r?.id).filter(id => typeof id === 'string');
    const pending = new Map(proposals(db, ws, auth, groups, ids).map(item => [item.kind + item.id, item]));
    return requests.map(request => {
      const id = typeof request?.id === 'string' ? request.id : null;
      const kind = ['assignment', 'plan_item'].includes(request?.kind) ? request.kind : null;
      const failed = message => ({ kind, id, ok: false, message });
      if (!kind || !id || typeof request.personId !== 'string' || typeof request.revision !== 'string') {
        return failed('Выберите поручение и исполнителя.');
      }
      const key = kind + id;
      const item = pending.get(key);
      try {
        if (!item) {
          const assignmentId = previousApproval(db, ws, auth, request, groups);
          if (assignmentId) return { kind, id, ok: true, assignmentId };
        }
        const person = item && groups.get(item.direction).find(p => p.id === request.personId);
        if (!person || request.revision !== item.revision) {
          return failed('Предложение изменилось или недоступно. Обновите список.');
        }
        const assignmentId = db.transaction(() => approve(db, ws, auth, item, person));
        pending.delete(key);
        return { kind, id, ok: true, assignmentId };
      } catch {
        return failed('Назначение не сохранено. Обновите список и повторите попытку.');
      }
    });
  });
}

import { resolveObjectAccess } from '../../access-control/src/service.mjs';
import { conflictingDirective } from '../../directive-archive/src/identity.mjs';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';

function value(value, maximum = 500) {
  if (value == null) return null;
  const result = String(value).trim();
  return result ? result.slice(0, maximum) : null;
}

function requiredTitle(input) {
  const title = value(input, 500);
  if (!title) throw new AppError('lifecycle_title_required', 'Укажите понятное название.', 400);
  return title;
}

function normalizedDocumentType(input) {
  const type = value(input, 80);
  if (!type) return null;
  if (!/^[a-z][a-z0-9_]*$/u.test(type)) {
    throw new AppError('document_type_invalid', 'Выберите допустимый вид документа.', 400);
  }
  return type;
}

function audit(database, workspaceId, actorPersonId, action, subjectKind, subjectId, details, now) {
  database.run(`
    INSERT INTO audit_log(
      id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, newId('audit'), workspaceId, actorPersonId || 'operator', action,
  subjectKind, subjectId, JSON.stringify(details || {}), now);
}

function documentRow(database, workspaceId, documentId) {
  return database.get(`
    SELECT d.*, replacement.title AS replacement_title
    FROM documents d
    LEFT JOIN documents replacement ON replacement.id = d.replacement_document_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, documentId) || null;
}

function planRow(database, workspaceId, planId) {
  return database.get(`
    SELECT p.*, replacement.title AS replacement_title, src.lifecycle_status AS source_lifecycle_status
    FROM plans p
    LEFT JOIN document_versions v ON v.id = p.source_document_version_id
    LEFT JOIN documents src ON src.id = v.document_id AND src.workspace_id = p.workspace_id
    LEFT JOIN plans replacement ON replacement.id = p.replacement_plan_id
    WHERE p.workspace_id = ? AND p.id = ?
  `, workspaceId, planId) || null;
}

function ensureDocument(database, workspaceId, documentId) {
  const item = documentRow(database, workspaceId, documentId);
  if (!item) throw new AppError('document_not_found', 'Документ не найден.', 404);
  return item;
}

function ensurePlan(database, workspaceId, planId) {
  const item = planRow(database, workspaceId, planId);
  if (!item) throw new AppError('plan_not_found', 'План не найден.', 404);
  return item;
}

function validateDocumentReplacement(database, workspaceId, documentId, replacementId) {
  if (!replacementId) return null;
  if (replacementId === documentId) {
    throw new AppError('replacement_self_reference', 'Нельзя указать объект заменой самому себе.', 409);
  }
  const replacement = documentRow(database, workspaceId, replacementId);
  if (!replacement) {
    throw new AppError('replacement_document_not_found', 'Заменяющий документ не найден в этом рабочем пространстве.', 404);
  }
  if ((replacement.lifecycle_status || 'active') !== 'active') {
    throw new AppError('replacement_document_archived', 'Заменяющий документ должен находиться в работе.', 409);
  }
  const visited = new Set([documentId]);
  let cursor = replacement;
  while (cursor?.replacement_document_id) {
    if (visited.has(cursor.replacement_document_id)) {
      throw new AppError('replacement_cycle', 'Получается замкнутая цепочка замен. Выберите другой документ.', 409);
    }
    visited.add(cursor.replacement_document_id);
    cursor = documentRow(database, workspaceId, cursor.replacement_document_id);
  }
  return replacement;
}

function validatePlanReplacement(database, workspaceId, planId, replacementId) {
  if (!replacementId) return null;
  if (replacementId === planId) {
    throw new AppError('replacement_self_reference', 'Нельзя указать объект заменой самому себе.', 409);
  }
  const replacement = planRow(database, workspaceId, replacementId);
  if (!replacement) {
    throw new AppError('replacement_plan_not_found', 'Заменяющий план не найден в этом рабочем пространстве.', 404);
  }
  if (replacement.status !== 'active' || (replacement.source_document_version_id && replacement.source_lifecycle_status !== 'active')) {
    throw new AppError('replacement_plan_archived', 'Заменяющий план должен находиться в работе.', 409);
  }
  const visited = new Set([planId]);
  let cursor = replacement;
  while (cursor?.replacement_plan_id) {
    if (visited.has(cursor.replacement_plan_id)) {
      throw new AppError('replacement_cycle', 'Получается замкнутая цепочка замен. Выберите другой план.', 409);
    }
    visited.add(cursor.replacement_plan_id);
    cursor = planRow(database, workspaceId, cursor.replacement_plan_id);
  }
  return replacement;
}

function count(database, sql, ...params) {
  return Number(database.get(sql, ...params)?.count || 0);
}

export function documentImpact(database, workspaceId, documentId) {
  const document = ensureDocument(database, workspaceId, documentId);
  const totals = database.get(`
    WITH versions AS (SELECT id FROM document_versions WHERE document_id = :documentId),
    linked_plans AS (SELECT id FROM plans WHERE source_document_version_id IN versions),
    items AS (SELECT id FROM plan_items WHERE plan_id IN linked_plans),
    orders AS (SELECT id FROM directives WHERE source_document_version_id IN versions),
    sessions AS (SELECT id FROM meetings WHERE source_document_version_id IN versions),
    agenda AS (SELECT id FROM agenda_items WHERE meeting_id IN sessions),
    resolutions AS (SELECT id FROM decisions WHERE agenda_item_id IN agenda),
    tasks AS (
      SELECT id, status, directive_id FROM assignments WHERE workspace_id = :workspaceId
        AND (directive_id IN orders OR id IN (
          SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id IN items
        ))
    ),
    sources(kind, id) AS (
      SELECT 'document', :documentId
      UNION ALL SELECT 'document_version', id FROM versions
      UNION ALL SELECT 'plan', id FROM linked_plans
      UNION ALL SELECT 'plan_item', id FROM items
      UNION ALL SELECT 'directive', id FROM orders
      UNION ALL SELECT 'assignment', id FROM tasks
      UNION ALL SELECT 'meeting', id FROM sessions
      UNION ALL SELECT 'agenda_item', id FROM agenda
      UNION ALL SELECT 'decision', id FROM resolutions
    )
    SELECT
      (SELECT COUNT(*) FROM versions) AS versions,
      (SELECT COUNT(*) FROM linked_plans) AS plans,
      (SELECT COUNT(*) FROM items) AS planItems,
      (SELECT COUNT(*) FROM orders) AS directives,
      (SELECT COUNT(*) FROM sessions) AS meetings,
      (SELECT COUNT(*) FROM resolutions) AS decisions,
      (SELECT COUNT(*) FROM tasks WHERE directive_id IN orders) AS directiveAssignments,
      (SELECT COUNT(*) FROM tasks) AS assignments,
      (SELECT COUNT(*) FROM tasks WHERE status NOT IN ('completed','cancelled')) AS activeAssignments,
      (SELECT COUNT(*) FROM calendar_items c JOIN sources s ON s.kind = c.source_kind AND s.id = c.source_id
        WHERE c.workspace_id = :workspaceId) AS calendarItems,
      (SELECT COUNT(*) FROM academic_grade_imports WHERE source_document_version_id IN versions) AS gradeImports,
      (SELECT COUNT(*) FROM document_templates WHERE source_document_version_id IN versions) AS extractionTemplates,
      (SELECT COUNT(*) FROM plan_document_templates WHERE source_document_version_id IN versions) AS planTemplates,
      (SELECT COUNT(*) FROM assignment_evidence WHERE document_version_id IN versions) AS assignmentReports,
      (SELECT COUNT(*) FROM (
        SELECT scientific_item_id FROM scientific_item_evidence WHERE document_version_id IN versions
        UNION SELECT id FROM scientific_items WHERE source_document_version_id IN versions
      )) AS scientificRecords,
      (SELECT COUNT(*) FROM supporting_documents WHERE document_version_id IN versions OR id IN (
        SELECT supporting_document_id FROM supporting_document_links WHERE target_kind = 'document' AND target_id = :documentId
      )) AS supportingDocuments,
      (SELECT COUNT(*) FROM plan_generation_runs WHERE generated_document_id = :documentId) AS generatedPlans
  `, { ':workspaceId': workspaceId, ':documentId': documentId });
  return { document: { id: document.id, title: document.title, status: document.lifecycle_status }, ...totals };
}

export function planImpact(database, workspaceId, planId) {
  const plan = ensurePlan(database, workspaceId, planId);
  const itemScope = 'SELECT id FROM plan_items WHERE plan_id = ?';
  const assignmentScope = `SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id IN (${itemScope})`;
  return {
    plan: { id: plan.id, title: plan.title, status: plan.status },
    items: count(database, 'SELECT COUNT(*) AS count FROM plan_items WHERE plan_id = ?', planId),
    completedItems: count(database, "SELECT COUNT(*) AS count FROM plan_items WHERE plan_id = ? AND status = 'completed'", planId),
    calendarItems: count(database, `SELECT COUNT(*) AS count FROM calendar_items WHERE source_kind = 'plan_item' AND source_id IN (${itemScope})`, planId),
    assignments: count(database, `SELECT COUNT(*) AS count FROM assignments WHERE id IN (${assignmentScope})`, planId),
    activeAssignments: count(database, `SELECT COUNT(*) AS count FROM assignments WHERE id IN (${assignmentScope}) AND status NOT IN ('completed','cancelled')`, planId),
    supportingDocuments: count(database, `SELECT COUNT(*) AS count FROM supporting_document_links WHERE target_kind = 'plan_item' AND target_id IN (${itemScope})`, planId),
    agendaItems: count(database, `SELECT COUNT(*) AS count FROM agenda_items WHERE source_kind = 'plan_item' AND source_id IN (${itemScope})`, planId)
  };
}

export function updateDocumentMetadata(database, workspaceId, documentId, body, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensureDocument(database, workspaceId, documentId);
  requireActive(current.lifecycle_status);
  const title = Object.prototype.hasOwnProperty.call(body, 'title') ? requiredTitle(body.title) : current.title;
  const documentType = Object.prototype.hasOwnProperty.call(body, 'documentType')
    ? normalizedDocumentType(body.documentType) : current.document_type;
  if (title === current.title && documentType === current.document_type) return current;
  database.transaction(() => {
    database.run(`
      UPDATE documents SET title = ?, document_type = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `, title, documentType || 'unknown', now, workspaceId, documentId);
    audit(database, workspaceId, actorPersonId, 'document.metadata_updated', 'document', documentId, {
      before: { title: current.title, documentType: current.document_type },
      after: { title, documentType: documentType || 'unknown' }
    }, now);
  });
  return documentRow(database, workspaceId, documentId);
}

export function updatePlanMetadata(database, workspaceId, planId, body, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensurePlan(database, workspaceId, planId);
  if (current.source_document_version_id && current.source_lifecycle_status !== 'active') {
    throw new AppError('source_inactive', 'Сначала восстановите исходник в разделе «Документы».', 409);
  }
  requireActive(current.status);
  const title = Object.prototype.hasOwnProperty.call(body, 'title') ? requiredTitle(body.title) : current.title;
  if (title === current.title) return current;
  database.transaction(() => {
    database.run('UPDATE plans SET title = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
      title, now, workspaceId, planId);
    audit(database, workspaceId, actorPersonId, 'plan.metadata_updated', 'plan', planId, {
      before: { title: current.title }, after: { title }
    }, now);
  });
  return planRow(database, workspaceId, planId);
}

export function archiveDocument(database, workspaceId, documentId, body = {}, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensureDocument(database, workspaceId, documentId);
  if (current.lifecycle_status === 'deleted') requireActive(current.lifecycle_status);
  const replacementId = value(body.replacementDocumentId, 120);
  const replacement = validateDocumentReplacement(database, workspaceId, documentId, replacementId);
  const reason = value(body.reason, 1000);
  if ((current.lifecycle_status || 'active') === 'archived'
      && (current.replacement_document_id || null) === (replacement?.id || null)
      && (current.archive_reason || null) === reason) return current;
  database.transaction(() => {
    database.run(`
      UPDATE documents
      SET lifecycle_status = 'archived', archived_at = ?, archived_by_person_id = ?,
        archive_reason = ?, replacement_document_id = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `, now, actorPersonId || null, reason, replacement?.id || null, now, workspaceId, documentId);
    audit(database, workspaceId, actorPersonId, 'document.archived', 'document', documentId, {
      reason, replacementDocumentId: replacement?.id || null, impact: documentImpact(database, workspaceId, documentId)
    }, now);
  });
  return documentRow(database, workspaceId, documentId);
}

export function restoreDocument(database, workspaceId, documentId, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensureDocument(database, workspaceId, documentId);
  if ((current.lifecycle_status || 'active') === 'active' && !current.replacement_document_id) return current;
  database.transaction(() => {
    if (current.lifecycle_status === 'deleted') {
      const directives = database.all(`SELECT d.* FROM directives d JOIN document_versions v ON v.id = d.source_document_version_id
        WHERE v.document_id = ? AND d.workspace_id = ? AND d.status <> 'deleted'`, documentId, workspaceId);
      for (const row of directives) checkRestoredDirective(database, workspaceId, row);
    }
    database.run(`
      UPDATE documents
      SET lifecycle_status = 'active', archived_at = NULL, archived_by_person_id = NULL,
        archive_reason = NULL, replacement_document_id = NULL, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `, now, workspaceId, documentId);
    audit(database, workspaceId, actorPersonId, 'document.restored', 'document', documentId, {
      previous: current.lifecycle_status, previousReplacementDocumentId: current.replacement_document_id || null
    }, now);
  });
  return documentRow(database, workspaceId, documentId);
}

export function archivePlan(database, workspaceId, planId, body = {}, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensurePlan(database, workspaceId, planId);
  if (current.status === 'deleted') requireActive(current.status);
  const replacementId = value(body.replacementPlanId, 120);
  const replacement = validatePlanReplacement(database, workspaceId, planId, replacementId);
  const reason = value(body.reason, 1000);
  if (current.status === 'archived'
      && (current.replacement_plan_id || null) === (replacement?.id || null)
      && (current.archive_reason || null) === reason) return current;
  database.transaction(() => {
    database.run(`
      UPDATE plans
      SET status = 'archived', archived_at = ?, archived_by_person_id = ?,
        archive_reason = ?, replacement_plan_id = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `, now, actorPersonId || null, reason, replacement?.id || null, now, workspaceId, planId);
    audit(database, workspaceId, actorPersonId, 'plan.archived', 'plan', planId, {
      reason, replacementPlanId: replacement?.id || null, impact: planImpact(database, workspaceId, planId)
    }, now);
  });
  return planRow(database, workspaceId, planId);
}

export function restorePlan(database, workspaceId, planId, actorPersonId = null, now = new Date().toISOString()) {
  const current = ensurePlan(database, workspaceId, planId);
  if (current.status === 'active' && !current.replacement_plan_id) return current;
  database.transaction(() => {
    database.run(`
      UPDATE plans
      SET status = 'active', archived_at = NULL, archived_by_person_id = NULL,
        archive_reason = NULL, replacement_plan_id = NULL, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `, now, workspaceId, planId);
    audit(database, workspaceId, actorPersonId, 'plan.restored', 'plan', planId, {
      previous: current.status, previousReplacementPlanId: current.replacement_plan_id || null
    }, now);
  });
  return planRow(database, workspaceId, planId);
}

// Inheriting one task gives rights on that task. Moving its entire source
// requires an explicit editor grant or responsibility for the whole object.
export function canManageLifecycle(access) {
  return Boolean(access?.allowed && (
    access.role === 'admin' || access.reason === 'policy_owner' ||
    access.reason === 'explicit_grant' || access.reason?.startsWith('manager_of_owner:')
  ));
}

export function canManageDirective(database, workspaceId, context, directiveId) {
  return canManageLifecycle(resolveObjectAccess(database, workspaceId, context, 'directive', directiveId, 'edit'));
}

export function canManageDocument(database, workspaceId, context, documentId) {
  return canManageLifecycle(resolveObjectAccess(database, workspaceId, context, 'document', documentId, 'edit'));
}

function requireActive(status) {
  if (status !== 'active') throw new AppError('lifecycle_inactive', 'Сначала восстановите запись.', 409);
}

function directiveRow(database, workspaceId, directiveId) {
  const row = database.get(`
    SELECT d.id, d.title, d.status, d.issued_at, d.document_number, d.directive_kind, d.issuer_raw,
      d.updated_at, doc.lifecycle_status AS source_status
    FROM directives d JOIN document_versions dv ON dv.id = d.source_document_version_id
    JOIN documents doc ON doc.id = dv.document_id AND doc.workspace_id = d.workspace_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, directiveId);
  if (!row) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
  return row;
}

export function directiveImpact(database, workspaceId, directiveId) {
  const row = directiveRow(database, workspaceId, directiveId);
  const points = 'SELECT id FROM assignments WHERE directive_id = ?';
  return {
    directive: { id: row.id, title: row.title, status: row.status },
    assignments: count(database, 'SELECT COUNT(*) AS count FROM assignments WHERE directive_id = ?', directiveId),
    activeAssignments: count(database, `SELECT COUNT(*) AS count FROM assignments WHERE directive_id = ?
      AND status NOT IN ('completed', 'cancelled')`, directiveId),
    calendarItems: count(database, `SELECT COUNT(*) AS count FROM calendar_items
      WHERE (source_kind = 'directive' AND source_id = ?)
      OR (source_kind = 'assignment' AND source_id IN (${points}))`, directiveId, directiveId),
    materials: count(database, 'SELECT COUNT(*) AS count FROM directive_report_materials WHERE directive_id = ?', directiveId)
      + count(database, `SELECT COUNT(*) AS count FROM assignment_evidence WHERE assignment_id IN (${points})`, directiveId)
  };
}

function checkRestoredDirective(database, workspaceId, row) {
  const conflict = conflictingDirective(database, workspaceId, {
    issuedAt: row.issued_at, documentNumber: row.document_number, directiveKind: row.directive_kind, issuerRaw: row.issuer_raw
  }, row.id);
  if (conflict) throw new AppError('directive_identity_conflict',
    'Уже есть другое распоряжение с этими реквизитами. Сверьте номер, дату и издателя перед восстановлением.', 409);
}

export function changeDirectiveLifecycle(database, workspaceId, id, action, actorPersonId, now = new Date().toISOString()) {
  const status = { archive: 'archived', delete: 'deleted', restore: 'active' }[action];
  if (!['active', 'deleted', 'archived'].includes(status)) throw new AppError('invalid_lifecycle', 'Неизвестное действие.', 400);
  return database.transaction(() => {
    const current = directiveRow(database, workspaceId, id);
    if (current.status === status) return current;
    if (current.source_status !== 'active') {
      throw new AppError('source_inactive', 'Сначала восстановите исходник в разделе «Документы».', 409);
    }
    if (action === 'archive') requireActive(current.status);
    if (action === 'restore') checkRestoredDirective(database, workspaceId, current);
    const impact = directiveImpact(database, workspaceId, id);
    database.run('UPDATE directives SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?', status, now, workspaceId, id);
    audit(database, workspaceId, actorPersonId, 'directive.' + (status === 'active' ? 'restored' : status), 'directive', id,
      { previous: current.status, status, impact }, now);
    return directiveRow(database, workspaceId, id);
  });
}

// A trash entry remains the same object, including its source and all links.
// A distinct state keeps accidental uploads out of normal archive searches.
export function moveToTrash(database, workspaceId, kind, id, actorPersonId, now = new Date().toISOString()) {
  if (!['document', 'plan'].includes(kind)) throw new AppError('invalid_lifecycle', 'Неизвестный объект.', 400);
  const document = kind === 'document';
  const find = document ? ensureDocument : ensurePlan;
  return database.transaction(() => {
    const current = find(database, workspaceId, id);
    const previous = document ? current.lifecycle_status : current.status;
    if (previous === 'deleted') return current;
    const impact = (document ? documentImpact : planImpact)(database, workspaceId, id);
    const target = document ? 'documents SET lifecycle_status' : 'plans SET status';
    database.run(`UPDATE ${target} = 'deleted', archived_at = ?, archived_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?`, now, actorPersonId || null, now, workspaceId, id);
    audit(database, workspaceId, actorPersonId, kind + '.deleted', kind, id,
      { previous, impact, previousReason: current.archive_reason }, now);
    return find(database, workspaceId, id);
  });
}

import { AppError } from '../../core/src/errors.mjs';

// Apply these predicates before sorting or limiting working views. Source rows,
// evidence, completion state and direct historical lookups remain intact.
function inactiveVersion(version) {
  return `EXISTS (
    SELECT 1 FROM document_versions v JOIN documents src ON src.id = v.document_id
    WHERE v.id = ${version} AND src.lifecycle_status <> 'active'
  )`;
}

const inactiveDirective = `(directive.status IN ('archived', 'deleted')
  OR ${inactiveVersion('directive.source_document_version_id')})`;
const inactivePlan = `(parent.status IN ('archived', 'deleted')
  OR ${inactiveVersion('parent.source_document_version_id')})`;
export const visibleScientificSourceSql = `NOT ${inactiveVersion('si.source_document_version_id')}`;
const hiddenItem = `(EXISTS (
  SELECT 1 FROM plan_item_relevance triage
  WHERE triage.plan_item_id = pi.id AND triage.department_relevance = 'not_ours'
) OR ${inactivePlan})`;

const activeParents = `(NOT EXISTS (
    SELECT 1 FROM directives directive WHERE directive.id = a.directive_id AND ${inactiveDirective}
  ) AND NOT EXISTS (
    SELECT 1 FROM plan_item_assignments link
    JOIN plan_items pi ON pi.id = link.plan_item_id JOIN plans parent ON parent.id = pi.plan_id
    WHERE link.assignment_id = a.id AND ${hiddenItem}
  ))`;

export const visibleAssignmentSql = `(COALESCE(a.directive_relevance, 'ours') = 'ours' AND ${activeParents})`;

export function assertActiveAssignment(db, ws, id) {
  if (db.get(`SELECT 1 FROM assignments a WHERE a.workspace_id = ? AND a.id = ? AND NOT ${activeParents}`, ws, id)) {
    throw new AppError('assignment_inactive', 'Сначала верните исходную запись в работу.', 409);
  }
}

// Calendar items and open reviews use (workspace_id, source_kind, source_id).
export const visibleSourceSql = `(CASE r.source_kind
  WHEN 'assignment' THEN NOT EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.workspace_id = r.workspace_id AND a.id = r.source_id AND NOT ${visibleAssignmentSql}
  )
  WHEN 'directive' THEN NOT EXISTS (
    SELECT 1 FROM directives directive WHERE directive.id = r.source_id AND ${inactiveDirective}
  )
  WHEN 'plan' THEN NOT EXISTS (
    SELECT 1 FROM plans parent WHERE parent.id = r.source_id AND ${inactivePlan}
  )
  WHEN 'plan_item' THEN NOT EXISTS (
    SELECT 1 FROM plan_items pi JOIN plans parent ON parent.id = pi.plan_id
    WHERE pi.id = r.source_id AND ${hiddenItem}
  )
  WHEN 'document' THEN NOT EXISTS (
    SELECT 1 FROM documents src WHERE src.id = r.source_id AND src.lifecycle_status <> 'active'
  )
  WHEN 'document_version' THEN NOT (
    ${inactiveVersion('r.source_id')} OR EXISTS (
      SELECT 1 FROM directives directive WHERE directive.source_document_version_id = r.source_id
        AND directive.status IN ('archived', 'deleted')
    ) OR EXISTS (
      SELECT 1 FROM plans parent WHERE parent.source_document_version_id = r.source_id
        AND parent.status IN ('archived', 'deleted')
    )
  )
  WHEN 'scientific_item' THEN NOT EXISTS (
    SELECT 1 FROM scientific_items si WHERE si.id = r.source_id AND NOT (${visibleScientificSourceSql})
  )
  WHEN 'meeting' THEN NOT EXISTS (
    SELECT 1 FROM meetings mt WHERE mt.id = r.source_id AND ${inactiveVersion('mt.source_document_version_id')}
  )
  WHEN 'agenda_item' THEN NOT EXISTS (
    SELECT 1 FROM agenda_items ag JOIN meetings mt ON mt.id = ag.meeting_id
    WHERE ag.id = r.source_id AND ${inactiveVersion('mt.source_document_version_id')}
  )
  WHEN 'decision' THEN NOT EXISTS (
    SELECT 1 FROM decisions dec JOIN agenda_items ag ON ag.id = dec.agenda_item_id
    JOIN meetings mt ON mt.id = ag.meeting_id
    WHERE dec.id = r.source_id AND ${inactiveVersion('mt.source_document_version_id')}
  )
  ELSE 1 END)`;

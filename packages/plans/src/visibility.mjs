import { AppError } from '../../core/src/errors.mjs';

// Use the same predicates for plan lists and generators. The original event,
// calendar links and execution state always stay intact.
export const activePlanSql = `p.status = 'active' AND (
  p.source_document_version_id IS NULL OR EXISTS (
    SELECT 1 FROM document_versions v JOIN documents src ON src.id = v.document_id
    WHERE v.id = p.source_document_version_id AND src.workspace_id = p.workspace_id
      AND src.lifecycle_status = 'active'
  ))`;
export const visibleItemSql = `NOT EXISTS (
  SELECT 1 FROM plan_item_relevance t
  WHERE t.plan_item_id = pi.id AND t.department_relevance = 'not_ours'
)`;

export function assertActivePlan(database, workspaceId, planId) {
  if (!database.get(`SELECT 1 FROM plans p WHERE p.workspace_id = ? AND p.id = ? AND ${activePlanSql}`, workspaceId, planId)) {
    throw new AppError('plan_inactive', 'Восстановите план и его исходный документ для редактирования.', 409);
  }
}

export function assertWorkingItem(database, workspaceId, itemId) {
  if (!database.get(`SELECT 1 FROM plan_items pi JOIN plans p ON p.id = pi.plan_id
    WHERE p.workspace_id = ? AND pi.id = ? AND ${activePlanSql} AND ${visibleItemSql}`, workspaceId, itemId)) {
    throw new AppError('plan_item_inactive', 'Верните пункт в рабочий план для редактирования.', 409);
  }
}

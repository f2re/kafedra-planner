import { resolvePlanAccess } from '../../../packages/plans/src/access.mjs';

// An imported plan can remain restricted even when one of its tasks was
// assigned to the current employee. Apply the same boundary to list, detail,
// progress and attachment responses without modifying stored evidence.
export function assignmentView(database, workspaceId, context, item, cache = new Map()) {
  if (!item || !context?.enabled || context.role === 'admin') return item;
  const ref = item.source_ref || item.sourceRef;
  const planId = item.plan_id || item.evidence?.planId || (ref?.parentKind === 'plan' && ref.parentId);
  if (!planId) return item;
  if (!cache.has(planId)) cache.set(planId, resolvePlanAccess(database, workspaceId, context, planId).allowed);
  if (cache.get(planId)) return item;
  const result = { ...item, restrictedSource: true };
  for (const key of ['plan_id', 'plan_title', 'plan_item_id', 'source_item_no', 'source_ref', 'sourceRef',
    'source_document_id', 'source_document_version_id', 'sourceDocumentId', 'evidence', 'evidence_json']) {
    delete result[key];
  }
  return result;
}

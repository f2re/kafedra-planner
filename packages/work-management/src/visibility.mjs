// Only current work lists use these predicates. A direct lookup still exposes
// the original assignment, calendar item and review history to authorized users.
export const visibleAssignmentSql = "COALESCE(a.directive_relevance, 'ours') = 'ours'";

// Calendar and review rows share (workspace_id, source_kind, source_id).
export const visibleSourceSql = `(r.source_kind <> 'assignment' OR NOT EXISTS (
  SELECT 1 FROM assignments a
  WHERE a.workspace_id = r.workspace_id AND a.id = r.source_id
    AND NOT (${visibleAssignmentSql})
))`;

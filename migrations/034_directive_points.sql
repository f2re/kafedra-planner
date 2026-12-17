-- NULL is unclassified (including an undone decision). Completion is independent.
ALTER TABLE assignments ADD COLUMN directive_relevance TEXT
  CHECK (directive_relevance IS NULL OR
    (directive_id IS NOT NULL AND directive_relevance IN ('ours', 'not_ours', 'unimportant')));

CREATE INDEX idx_directive_point_decisions
  ON audit_log(workspace_id, subject_id, created_at DESC)
  WHERE subject_kind = 'assignment'
    AND action IN ('assignment.responsibility_changed', 'directive.point_changed');

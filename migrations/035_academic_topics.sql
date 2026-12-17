-- Each subject journal has its own chain of revisions within a group/period.
-- Existing multi-subject reports keep their original common slot.
ALTER TABLE academic_grade_imports ADD COLUMN subject_key TEXT NOT NULL DEFAULT '';
ALTER TABLE academic_grade_imports ADD COLUMN discipline_name TEXT;
ALTER TABLE academic_grade_imports ADD COLUMN deleted_at TEXT;
DROP INDEX idx_academic_grade_imports_current;
CREATE UNIQUE INDEX idx_academic_grade_imports_current
ON academic_grade_imports(workspace_id, group_id, period_id, subject_key)
WHERE is_current = 1;

-- Replace the two single-value uniqueness constraints. The migration transaction
-- copies every old row (including identifiers and locators) before removing the
-- old tables. Both are leaf tables and have no inbound foreign keys.
CREATE TABLE academic_grade_import_disciplines_new (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL REFERENCES academic_grade_imports(id) ON DELETE CASCADE,
  discipline_id TEXT NOT NULL REFERENCES academic_disciplines(id) ON DELETE RESTRICT,
  source_column INTEGER NOT NULL CHECK(source_column > 0),
  source_name TEXT NOT NULL,
  source_header_cell TEXT NOT NULL,
  created_at TEXT NOT NULL,
  topic_name TEXT,
  UNIQUE(import_id, source_column)
) STRICT;
INSERT INTO academic_grade_import_disciplines_new SELECT old.*, NULL FROM academic_grade_import_disciplines old;
DROP TABLE academic_grade_import_disciplines;
ALTER TABLE academic_grade_import_disciplines_new RENAME TO academic_grade_import_disciplines;

CREATE TABLE academic_grade_records_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  import_id TEXT NOT NULL REFERENCES academic_grade_imports(id) ON DELETE CASCADE,
  membership_id TEXT NOT NULL REFERENCES academic_group_memberships(id) ON DELETE RESTRICT,
  discipline_id TEXT NOT NULL REFERENCES academic_disciplines(id) ON DELETE RESTRICT,
  raw_value TEXT NOT NULL,
  grade_category TEXT NOT NULL CHECK(grade_category IN (
    'excellent', 'good', 'satisfactory', 'unsatisfactory', 'not_attested', 'unknown'
  )),
  numeric_value INTEGER CHECK(numeric_value IS NULL OR numeric_value BETWEEN 2 AND 5),
  normalization_rule TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('accepted', 'needs_review')),
  review_message TEXT,
  sheet_name TEXT NOT NULL,
  cell_address TEXT NOT NULL,
  row_no INTEGER NOT NULL CHECK(row_no > 0),
  column_no INTEGER NOT NULL CHECK(column_no > 0),
  source_locator_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  corrected_value TEXT,
  UNIQUE(import_id, sheet_name, row_no, column_no)
) STRICT;
INSERT INTO academic_grade_records_new SELECT old.*, NULL FROM academic_grade_records old;
DROP TABLE academic_grade_records;
ALTER TABLE academic_grade_records_new RENAME TO academic_grade_records;

CREATE INDEX idx_academic_grade_records_summary
ON academic_grade_records(import_id, discipline_id, grade_category);
CREATE INDEX idx_academic_grade_columns
ON academic_grade_import_disciplines(import_id, discipline_id, source_column);

-- Triage is independent of the source, calendar and execution status.
CREATE TABLE plan_relevance_runs (
  plan_id TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  department TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation >= 1)
) STRICT;

CREATE TABLE plan_item_relevance (
  plan_item_id TEXT PRIMARY KEY REFERENCES plan_items(id) ON DELETE CASCADE,
  department_relevance TEXT CHECK(department_relevance IN ('ours','not_ours')),
  advice_json TEXT NOT NULL CHECK(json_valid(advice_json))
) STRICT;

-- Unlinked rows can be set aside before they become tasks.
CREATE TABLE plan_source_row_relevance (
  source_row_id TEXT PRIMARY KEY REFERENCES plan_source_rows(id) ON DELETE CASCADE,
  department_relevance TEXT CHECK(department_relevance IN ('ours','not_ours')),
  advice_json TEXT NOT NULL CHECK(json_valid(advice_json))
) STRICT;

-- A correction invalidates an inference on the previous wording, never a human decision.
CREATE TRIGGER plan_item_relevance_invalidate AFTER UPDATE OF title, description, responsible_raw, responsible_person_id ON plan_items
WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description
 OR OLD.responsible_raw IS NOT NEW.responsible_raw OR OLD.responsible_person_id IS NOT NEW.responsible_person_id
BEGIN
  DELETE FROM plan_item_relevance WHERE plan_item_id = NEW.id AND json_extract(advice_json, '$.method') <> 'manual';
END;

-- A person belongs to one workspace. Expertise never grants an object permission.
CREATE TABLE person_specializations (
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK(direction IN (
    'science','education','personnel','safety','finance','digital','organizational','everyday'
  )),
  created_at TEXT NOT NULL,
  PRIMARY KEY(person_id, direction)
) STRICT;
CREATE INDEX idx_specializations_direction ON person_specializations(direction, person_id);

-- Only provenance and replay keys. Titles, dates, status and executors remain
-- on assignments and calendar_items. Ordinary manual calendar entries stay shared.
CREATE TABLE personal_work_creations (
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 1 AND 128),
  request_hash TEXT NOT NULL,
  assignment_id TEXT UNIQUE REFERENCES assignments(id) ON DELETE RESTRICT,
  calendar_item_id TEXT UNIQUE REFERENCES calendar_items(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(person_id, request_id),
  CHECK((assignment_id IS NULL) <> (calendar_item_id IS NULL))
) STRICT;

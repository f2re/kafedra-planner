-- Private assets are part of the database backup, never of document intake or FTS.
CREATE TABLE circulation_sheets (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  directive_id TEXT NOT NULL REFERENCES directives(id),
  version_id TEXT NOT NULL REFERENCES document_versions(id),
  revision TEXT NOT NULL,
  heading TEXT NOT NULL,
  content TEXT NOT NULL,
  due TEXT,
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX circulation_latest ON circulation_sheets(workspace_id, directive_id, created_at);
CREATE TABLE circulation_rows (
  sheet_id TEXT NOT NULL REFERENCES circulation_sheets(id),
  person_id TEXT NOT NULL REFERENCES people(id),
  full_name TEXT NOT NULL,
  position TEXT NOT NULL,
  unit TEXT NOT NULL,
  PRIMARY KEY(sheet_id, person_id)
) STRICT;
CREATE TABLE circulation_samples (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  account_id TEXT NOT NULL REFERENCES auth_accounts(id),
  person_id TEXT NOT NULL REFERENCES people(id),
  sample_id TEXT NOT NULL UNIQUE,
  image BLOB NOT NULL,
  PRIMARY KEY(workspace_id, account_id, person_id)
) STRICT;
CREATE TABLE circulation_scans (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES circulation_sheets(id),
  content BLOB NOT NULL,
  format TEXT NOT NULL,
  digest TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(sheet_id, digest)
) STRICT;
CREATE TABLE circulation_receipts (
  sheet_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  account_id TEXT REFERENCES auth_accounts(id),
  sample_id TEXT,
  image BLOB,
  scan_id TEXT REFERENCES circulation_scans(id),
  confirmed_at TEXT NOT NULL,
  PRIMARY KEY(sheet_id, person_id),
  FOREIGN KEY(sheet_id, person_id) REFERENCES circulation_rows(sheet_id, person_id),
  CHECK ((scan_id IS NOT NULL AND image IS NULL AND sample_id IS NULL) OR
         (scan_id IS NULL AND image IS NOT NULL AND account_id IS NOT NULL AND sample_id IS NOT NULL))
) STRICT;
CREATE TABLE circulation_templates (
  directive_id TEXT PRIMARY KEY REFERENCES directives(id),
  document_xml TEXT NOT NULL,
  actor TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE circulation_exports (
  sheet_id TEXT NOT NULL REFERENCES circulation_sheets(id),
  snapshot TEXT NOT NULL,
  format TEXT NOT NULL,
  digest TEXT NOT NULL,
  content BLOB NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(sheet_id, snapshot, format)
) STRICT;

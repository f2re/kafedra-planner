-- Project Memory & Project Identity (Память и идентификация проекта)
CREATE TABLE IF NOT EXISTS project_memory_profiles (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  project_name TEXT NOT NULL DEFAULT '',
  project_code TEXT NOT NULL DEFAULT '',
  mission_summary TEXT NOT NULL DEFAULT '',
  directions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(directions_json)),
  terminology_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(terminology_json)),
  agent_directives TEXT NOT NULL DEFAULT '',
  auto_summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(auto_summary_json)),
  auto_sync_enabled INTEGER NOT NULL DEFAULT 1 CHECK (auto_sync_enabled IN (0, 1)),
  identity_locked INTEGER NOT NULL DEFAULT 0 CHECK (identity_locked IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  updated_by_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS project_memory_entries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('identity', 'direction', 'activity', 'rule', 'terminology', 'correction')),
  direction_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('auto', 'admin')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'archived')),
  confidence REAL NOT NULL DEFAULT 1.0,
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence_json)),
  source_fingerprint TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  created_by_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  updated_by_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_memory_entries_fp
  ON project_memory_entries(workspace_id, source_fingerprint)
  WHERE source_fingerprint <> '';

CREATE INDEX IF NOT EXISTS idx_project_memory_entries_ws_status
  ON project_memory_entries(workspace_id, status, category, pinned);

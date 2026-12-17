-- A second recognition pass may produce different text for the same file.
-- A correction applies only to its exact machine text and immutable version.
CREATE TABLE document_ocr_corrections (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  document_version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  recognition_sha256 TEXT NOT NULL CHECK (length(recognition_sha256) = 64),
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  page_no INTEGER,
  original_text TEXT NOT NULL,
  previous_text TEXT NOT NULL,
  corrected_text TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (document_version_id, revision)
) STRICT;
CREATE INDEX idx_ocr_corrections_text
ON document_ocr_corrections(document_version_id, recognition_sha256, line_no, revision DESC);

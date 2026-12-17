// Older installations may contain several independent cards for the same file.
// Collapse dates only within the caller's visible set. Keep every card and its
// attachments reachable, even when the user cannot see the earliest copy.
function copies(db, ws, ids) {
  const result = new Map();
  if (ids.length < 2) return result;
  const first = new Map();
  for (const row of db.all(`
    SELECT d.id, dv.blob_sha256, d.issued_at
    FROM directives d JOIN document_versions dv ON dv.id = d.source_document_version_id
    WHERE d.workspace_id = ? AND d.id IN (SELECT value FROM json_each(?))
    ORDER BY d.created_at, d.id
  `, ws, JSON.stringify(ids))) {
    const key = JSON.stringify([row.blob_sha256, row.issued_at]);
    if (first.has(key)) result.set(row.id, first.get(key));
    else first.set(key, row.id);
  }
  return result;
}

export function markArchiveCopies(db, ws, items) {
  const map = copies(db, ws, items.map((item) => item.id));
  for (const item of items) if (map.has(item.id)) item.duplicateOf = map.get(item.id);
}

export function distinctDirectiveDates(db, ws, items) {
  const rows = items.filter((item) => item.source_kind === 'directive');
  const map = copies(db, ws, rows.map((item) => item.source_id));
  const dates = new Map(rows.map((item) => [item.source_id, item.starts_at]));
  return items.filter((item) => item.source_kind !== 'directive'
    || dates.get(map.get(item.source_id)) !== item.starts_at);
}

// Match source bytes before considering operator-entered or extracted metadata.
// Never use the filename, caption or date alone as a directive identity.
export function directiveByHash(database, workspaceId, sha256) {
  return database.get(`
    SELECT d.id, dv.document_id, dv.id AS version_id, dv.processing_status
    FROM document_versions dv
    JOIN directives d ON d.source_document_version_id = dv.id
    WHERE dv.blob_sha256 = ? AND d.workspace_id = ?
    ORDER BY d.created_at, d.id LIMIT 1
  `, sha256, workspaceId);
}

function normalized(value) {
  return String(value ?? '').trim().toLowerCase().replaceAll('ё', 'е')
    .replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, ' ');
}

function numberKey(value) {
  return normalized(value).replace(/^(?:№|номер\s+|no(?:\.|(?=\s|\d))|n(?=\s*\d))/u, '').replace(/\s+/gu, '');
}

export function directiveKindKey(value) {
  const key = normalized(value);
  if (key === 'приказ') return 'order';
  if (key === 'указ') return 'decree';
  if (key === 'распоряжение') return 'directive';
  return key;
}

function issuerKey(value) {
  return normalized(value).replace(/^(?:издатель|подписал|подписант)\s*[:-]\s*/u, '');
}

export function conflictingDirective(database, workspaceId, {
  issuedAt, documentNumber, directiveKind, issuerRaw
}, excludeId = null) {
  const number = numberKey(documentNumber);
  if (!issuedAt || !number) return null;
  const kind = directiveKindKey(directiveKind);
  const issuer = issuerKey(issuerRaw);
  return database.all(`
    SELECT id, directive_kind, document_number, issuer_raw FROM directives
    WHERE workspace_id = ? AND issued_at = ?
  `, workspaceId, issuedAt).find((row) => {
    if (row.id === excludeId || directiveKindKey(row.directive_kind) !== kind
      || numberKey(row.document_number) !== number) return false;
    // An unknown issuer cannot disambiguate a collision. Ask for clarification.
    const other = issuerKey(row.issuer_raw);
    return !issuer || !other || issuer === other;
  }) || null;
}

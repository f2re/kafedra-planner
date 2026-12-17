import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const revisionOf = (id, fingerprint, sequence) => digest(`${id}:${fingerprint}:${sequence}`);
const conflict = () => new AppError('ocr_text_changed', 'Текст или версия изменились. Откройте документ заново.', 409);

function currentRows(db, ws, versionId, fingerprint) {
  return db.all(`SELECT c.line_no AS line, c.original_text AS original, c.corrected_text AS text
    FROM document_ocr_corrections c JOIN (
      SELECT line_no, MAX(revision) AS revision FROM document_ocr_corrections
      WHERE workspace_id = ? AND document_version_id = ? AND recognition_sha256 = ?
      GROUP BY line_no
    ) recent ON c.document_version_id = ? AND c.revision = recent.revision`,
  ws, versionId, fingerprint, versionId);
}

// Keep line numbers and line endings stable for evidence and downstream parsers.
export function effectiveDocumentText(db, ws, versionId, extractedText) {
  if (!extractedText || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_ocr_corrections'")) {
    return extractedText;
  }
  const rows = currentRows(db, ws, versionId, digest(extractedText));
  if (!rows.length) return extractedText;
  const parts = extractedText.split(/(\r\n|\r|\n)/u);
  for (const { line, original, text } of rows) {
    const index = (line - 1) * 2;
    if (parts[index] === original) parts[index] = text;
  }
  return parts.join('');
}

export function correctionSource(db, ws, documentId, expected = null) {
  const row = db.get(`SELECT d.title, d.lifecycle_status, dv.id, dv.version_no, dv.processing_status,
    dv.extracted_text, COALESCE((SELECT MAX(c.revision) FROM document_ocr_corrections c
      WHERE c.document_version_id = dv.id AND c.workspace_id = d.workspace_id), 0) AS sequence
    FROM documents d JOIN document_versions dv ON dv.id = d.current_version_id AND dv.document_id = d.id
    WHERE d.workspace_id = ? AND d.id = ?`, ws, documentId);
  if (!row) throw new AppError('document_not_found', 'Документ не найден.', 404);
  const active = row.lifecycle_status === 'active';
  if (expected && !active) throw new AppError('ocr_archived', 'Для правки верните документ в работу.', 409);
  if (!['processed', 'needs_review'].includes(row.processing_status) || !row.extracted_text) {
    throw new AppError('ocr_not_ready', 'Пока нет распознанного текста. Проверьте исходник или повторите распознавание.', 409);
  }
  const fingerprint = digest(row.extracted_text);
  const revision = revisionOf(row.id, fingerprint, row.sequence);
  if (expected && (expected.versionId !== row.id || expected.revision !== revision)) throw conflict();
  const lines = row.extracted_text.split(/\r\n|\r|\n/u);
  const changes = new Map(currentRows(db, ws, row.id, fingerprint).map(item => [item.line, item.text]));
  return {
    title: row.title, versionId: row.id, versionNo: row.version_no, active,
    sequence: row.sequence, fingerprint, revision, lines, changes
  };
}

export function ocrLocations(db, source, selected) {
  const result = new Map();
  // Do not attach Tesseract metadata to an unrelated text-layer line.
  const rows = db.all(`SELECT text, json_extract(metadata_json, '$.textLineStart') AS line,
      json_extract(locator_json, '$.page') AS page, json_extract(metadata_json, '$.confidence') AS confidence,
      CASE WHEN json_type(metadata_json, '$.words') = 'array' THEN json_extract(metadata_json, '$.words') END AS words
    FROM document_blocks WHERE document_version_id = ? AND block_type = 'ocr_line'
      AND json_valid(metadata_json) AND json_valid(locator_json)
      ${selected ? "AND json_extract(metadata_json, '$.textLineStart') IN (SELECT value FROM json_each(?))" : ''}`,
  source.versionId, ...(selected ? [JSON.stringify(selected)] : []));
  for (const row of rows) {
    const raw = source.lines[row.line - 1];
    if (!raw || raw.trim() !== row.text) continue;
    const offset = raw.length - raw.trimStart().length;
    const words = row.words ? JSON.parse(row.words) : [];
    const uncertain = words.filter(word => Number.isFinite(word?.confidence) && word.confidence >= 0 && word.confidence < 72
      && Number.isInteger(word.start) && Number.isInteger(word.end)
      && word.start >= 0 && word.end > word.start && word.end <= row.text.length)
      .map(word => [offset + word.start, offset + word.end]);
    const confidence = Number.isFinite(row.confidence) && row.confidence >= 0 ? row.confidence : null;
    result.set(row.line, { page: Number.isInteger(row.page) && row.page > 0 ? row.page : null, confidence, uncertain });
  }
  return result;
}

export function correctionHistory(db, ws, source) {
  return db.all(`SELECT line_no AS line, page_no AS page, previous_text AS before, corrected_text AS text,
      c.revision AS sequence, c.created_at AS createdAt, recognition_sha256 = ? AS applicable,
      COALESCE(p.display_name, 'Оператор') AS author
    FROM document_ocr_corrections c LEFT JOIN people p ON p.workspace_id = c.workspace_id AND c.actor = 'person:' || p.id
    WHERE c.workspace_id = ? AND c.document_version_id = ? ORDER BY c.revision DESC LIMIT 30`,
  source.fingerprint, ws, source.versionId);
}

export function saveOcrCorrection(db, ws, documentId, body, personId) {
  const { line, text } = body;
  if (!Number.isInteger(line) || line < 1 || typeof text !== 'string' || text.length > 128_000 ||
      /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/u.test(text) || !text.isWellFormed()) {
    throw new AppError('ocr_line_invalid', 'Введите одну строку без переносов и служебных символов.', 400);
  }
  const source = correctionSource(db, ws, documentId, body);
  const original = source.lines[line - 1];
  if (original === undefined) throw conflict();
  const before = source.changes.get(line) ?? original;
  const { versionId, fingerprint } = source;
  if (before !== text) {
    const page = ocrLocations(db, source, [line]).get(line)?.page ?? null;
    const actor = personId ? 'person:' + personId : 'operator';
    const now = new Date().toISOString();
    const sequence = source.sequence + 1;
    db.run(`INSERT INTO document_ocr_corrections(workspace_id, document_version_id, revision, recognition_sha256,
      line_no, page_no, original_text, previous_text, corrected_text, actor, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, ws, versionId, sequence, fingerprint, line, page, original, before, text, actor, now);
    db.run(`INSERT INTO audit_log(id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at)
      VALUES (?,?,?,'document.ocr_corrected','document_version',?,?,?)`, newId('audit'), ws, actor, versionId,
    JSON.stringify({ sequence, line, page, restored: text === original }), now);
    source.revision = revisionOf(versionId, fingerprint, sequence);
  }
  return { line, text, versionId, revision: source.revision, history: correctionHistory(db, ws, source) };
}

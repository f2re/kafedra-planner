import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { enqueueJob } from '../../storage/src/jobs.mjs';
import { DOCUMENT_TASK } from './document-task.mjs';
import { loadLlmSettings } from './llm-config-store.mjs';
import { isValidLlmEndpoint } from './local-completion.mjs';
import { effectiveDocumentText } from '../../storage/src/ocr-corrections.mjs';

const keyPrefix = DOCUMENT_TASK.version + ':';
const jobKey = (versionId) => keyPrefix + versionId;
const sourceHash = (text) => createHash('sha256').update(text).digest('hex');

// A job only refers to the current, active source. Generated copies and internal
// template previews must never feed themselves back into the import pipeline.
const eligible = `
  FROM documents d
  JOIN document_versions v ON v.id = d.current_version_id AND v.document_id = d.id
  WHERE d.document_type NOT IN ('monthly_plan_export', 'meeting_template_profile', 'meeting_template_test')
    AND v.processing_status IN ('processed', 'needs_review') AND v.structure_status <> 'generated'
    AND v.extracted_text IS NOT NULL AND trim(v.extracted_text, char(9,10,13,32)) <> ''
`;

const active = eligible + " AND d.lifecycle_status = 'active'";

export function analysisEligible(database, workspaceId, versionId) {
  return Boolean(database.get(`SELECT 1 ${active} AND d.workspace_id = ? AND v.id = ?`, workspaceId, versionId));
}

export function analysisSource(database, workspaceId, versionId, { history = false } = {}) {
  const row = database.get(`SELECT d.document_type, v.extracted_text ${history ? eligible : active}
    AND d.workspace_id = ? AND v.id = ?`, workspaceId, versionId);
  if (!row) return null;
  const text = effectiveDocumentText(database, workspaceId, versionId, row.extracted_text);
  return { text, type: row.document_type, hash: sourceHash(text) };
}

export function activeDocumentModel(config = {}) {
  const settings = { ...config, ...loadLlmSettings(config.dataDir, config) };
  return settings.llmEnabled && isValidLlmEndpoint(settings.llmEndpoint) ? settings : null;
}

function analysisJob(database, versionId) {
  return database.get("SELECT * FROM jobs WHERE kind = 'enrich_document' AND idempotency_key = ?", jobKey(versionId));
}

// Identify gaps by character range, not by response count. A retry may use
// a smaller context, so one rejected piece can subsequently span several calls.
function missingRanges(database, payload, length) {
  const ready = database.all(`
    SELECT json_extract(response_json, '$.offset') AS start,
           json_extract(response_json, '$.endOffset') AS end,
           json_extract(response_json, '$.nextLine') AS nextLine
    FROM llm_extraction_runs WHERE workspace_id = ? AND document_version_id = ?
      AND status = 'completed' AND purpose IN ('document_enrichment','directive_enrichment')
      AND json_extract(response_json, '$.batch') = ? ORDER BY start
  `, payload.workspaceId, payload.versionId, payload.batch);
  const missing = [];
  let offset = 0;
  let startLine = 1;
  for (const part of ready) {
    if (part.end <= offset) continue;
    if (part.start > offset) missing.push({ offset, startLine, endOffset: part.start });
    offset = part.end;
    startLine = part.nextLine;
  }
  if (offset < length) missing.push({ offset, startLine, endOffset: length });
  return missing;
}

export function documentAnalysis(database, workspaceId, versionId) {
  const job = analysisJob(database, versionId);
  if (!job || job.status === 'cancelled') return null;
  const payload = JSON.parse(job.payload_json);
  if (payload.workspaceId !== workspaceId) return null;
  const source = analysisSource(database, workspaceId, versionId, { history: true });
  if (!source || payload.hash !== source.hash || payload.type !== source.type) return null;

  // Successful chunks survive retries. A later failed attempt must never
  // discard a previously verified passage or replace it with a raw model reply.
  const runs = database.all(`
    SELECT status, response_json, model, completed_at FROM llm_extraction_runs
    WHERE workspace_id = ? AND document_version_id = ? AND purpose IN ('document_enrichment','directive_enrichment')
      AND json_extract(response_json, '$.batch') = ?
    ORDER BY rowid
  `, workspaceId, versionId, payload.batch);
  const found = new Map();
  for (const run of runs) {
    const { items } = JSON.parse(run.response_json);
    for (const item of items) found.set(JSON.stringify(item), item);
  }
  const items = [...found.values()].sort((a, b) => a.startLine - b.startLine);
  let status = job.status;
  if (status === 'failed' || status === 'completed') {
    if (missingRanges(database, payload, source.text.length).length) {
      status = items.length || runs.some((run) => run.status === 'completed') ? 'partial' : 'failed';
    }
  }
  return { status, items, model: new Set(runs.map((run) => run.model)).size === 1 ? runs[0].model : null,
    completedAt: ['completed', 'partial', 'failed'].includes(status) ? job.updated_at : null };
}

function schedule(database, workspaceId, versionId, { retry = false, model }) {
  const source = analysisSource(database, workspaceId, versionId);
  if (!source) return false;
  const job = analysisJob(database, versionId);
  const prior = job && JSON.parse(job.payload_json);
  const same = prior && prior.hash === source.hash && prior.type === source.type;
  if (same && job.status !== 'cancelled' && (!retry || !['completed', 'failed'].includes(job.status))) return false;
  if (!model && (!job || same)) return false;
  const payload = same ? prior : { workspaceId, versionId, type: source.type, hash: source.hash,
    batch: newId('analysis'), offset: 0, startLine: 1 };
  if (retry && same) {
    const missing = missingRanges(database, payload, source.text.length);
    if (!missing.length) return false;
    Object.assign(payload, missing.shift(), { remaining: missing });
  }
  if (!job) {
    enqueueJob(database, { kind: 'enrich_document', priority: -20, maxAttempts: 3,
      idempotencyKey: jobKey(versionId), payload });
  } else {
    const now = new Date().toISOString();
    database.run(`
      UPDATE jobs SET status = ?, payload_json = ?, attempts = 0, available_at = ?,
        locked_by = NULL, lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?
    `, model ? 'queued' : 'cancelled', JSON.stringify(payload), now, now, job.id);
  }
  return true;
}

export function queueDocumentAnalysis(database, workspaceId, versionId, config, retry = false) {
  const model = activeDocumentModel(config);
  if (!model && !analysisJob(database, versionId)) return false;
  return database.transaction(() => schedule(database, workspaceId, versionId, { model, retry }));
}

export function retryDocumentAnalysis(database, workspaceId, versionId, config) {
  return database.transaction(() => {
    if (!analysisEligible(database, workspaceId, versionId)) {
      throw new AppError('document_analysis_unavailable', 'Нет доступного текста для разбора.', 409);
    }
    const model = activeDocumentModel(config);
    if (!model) throw new AppError('local_llm_disabled', 'Для разбора включите модель ИИ в настройках ассистента.', 409);
    schedule(database, workspaceId, versionId, { model, retry: true });
    return documentAnalysis(database, workspaceId, versionId);
  });
}

// Page over cheap identifiers first. Steady-state sweeps do not read text or
// recalculate hashes for the whole collection. Restored versions are eligible again.
export function sweepDocumentAnalysis(database, config, cursor = 0, logger) {
  const model = activeDocumentModel(config);
  if (!model) return 0;
  const rows = database.all(`
    SELECT d.rowid AS cursor, d.workspace_id, d.current_version_id, j.status,
      d.document_type <> json_extract(j.payload_json, '$.type') AS reclassified
    FROM documents d LEFT JOIN jobs j ON j.idempotency_key = ? || d.current_version_id
    WHERE d.rowid > ? ORDER BY d.rowid LIMIT 24
  `, keyPrefix, cursor);
  for (const row of rows) {
    if (row.status && row.status !== 'cancelled' && !row.reclassified) continue;
    try {
      database.transaction(() => schedule(database, row.workspace_id, row.current_version_id, { model }));
    } catch {
      logger?.warn?.('optional document scheduling failed', { versionId: row.current_version_id });
    }
  }
  return rows.length === 24 ? rows.at(-1).cursor : 0;
}

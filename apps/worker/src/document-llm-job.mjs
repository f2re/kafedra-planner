import { createHash } from 'node:crypto';
import { newId } from '../../../packages/core/src/ids.mjs';
import { completeJob, failJob } from '../../../packages/storage/src/jobs.mjs';
import { recordLlmRun } from '../../../packages/work-management/src/service.mjs';
import { proposeDirectiveWithLlama, proposeProtocolWithLlama } from '../../../packages/ai/src/llama-client.mjs';
import { activeDocumentModel, analysisSource } from '../../../packages/ai/src/document-analysis.mjs';
import { selectMemoryForTask } from '../../../packages/ai/src/project-memory.mjs';
import {
  DOCUMENT_TASK, documentChunk, analyzeDocumentChunk, verifiedQuote
} from '../../../packages/ai/src/document-task.mjs';

const directiveTypes = ['directive', 'order', 'decree'];
const unavailable = /^(?:local_llm_(?:failed|timeout)|llm_(?:timeout|request_failed|http_(?:429|5\d\d)))$/u;

// Keep the structured proposal for directives and minutes. Only verbatim
// excerpts go into the general document view. No model output enters persist*.
async function analyze({ type, chunk, config, fetchImpl, projectMemory = null }) {
  const protocol = type === 'department_protocol';
  if (chunk.offset || (!protocol && !directiveTypes.includes(type))) {
    return analyzeDocumentChunk({ chunk, config, fetchImpl, projectMemory });
  }
  const propose = protocol ? proposeProtocolWithLlama : proposeDirectiveWithLlama;
  const task = await propose({ config, text: chunk.text, deterministic: { kind: type }, fetchImpl, projectMemory });
  if (task.error === 'llm_context_too_small') return analyzeDocumentChunk({ chunk, config, fetchImpl, projectMemory });
  const result = { status: task.status, error: task.error || null, promptVersion: task.promptVersion,
    items: [], directive: !protocol };
  // A malformed row must not discard the other rows. Recover only literal
  // excerpts from rejected proposals, never their unvalidated fields.
  const output = task.status === 'completed' ? task.output : task.output?.proposal;
  if (!output) return result;
  const rows = protocol ? output.agendaItems ?? output.agenda ?? [] : output.assignments;
  if (!Array.isArray(rows)) return { ...result, status: 'failed', error: 'llm_unverified_proposal' };
  for (const row of rows.slice(0, 100)) {
    const quote = verifiedQuote(chunk, protocol ? 'Вопрос повестки' : 'Поручение', row?.sourceQuote);
    if (quote) result.items.push(quote);
  }
  if (task.status !== 'completed' || result.items.length !== rows.length) {
    return { ...result, status: result.items.length ? 'partial' : 'failed', error: 'llm_unverified_proposal' };
  }
  for (const [label, value] of [['Дата', output.meetingDateRaw ?? output.issuedAt],
    ['Председатель', output.chairperson ?? output.chairman], ['Секретарь', output.secretary],
    ['Заголовок', output.title]]) {
    const quote = verifiedQuote(chunk, label, value);
    if (quote) result.items.push(quote);
  }
  result.proposal = output;
  return result;
}

function recordChunk(database, payload, chunk, result, config, durationMs, now, projectMemory = null) {
  const { workspaceId, versionId } = payload;
  const output = { batch: payload.batch, offset: chunk.offset, endOffset: chunk.endOffset,
    nextLine: chunk.nextLine, items: result.items,
    ...(projectMemory?.memoryHash ? { memoryHash: projectMemory.memoryHash } : {}) };
  const inputSha256 = createHash('sha256')
    .update(projectMemory?.memoryHash ? `${chunk.text}:${projectMemory.memoryHash}` : chunk.text)
    .digest('hex');
  if (result.directive) {
    recordLlmRun(database, workspaceId, versionId, {
      ...result, inputSha256, endpoint: config.llmEndpoint, model: config.llmModel, durationMs,
      output: { ...result.proposal, ...output }
    }, now);
  } else {
    database.run(`
      INSERT INTO llm_extraction_runs(
        id, workspace_id, document_version_id, purpose, endpoint, model, prompt_version, input_sha256,
        status, response_json, error_message, duration_ms, created_at, completed_at
      ) VALUES (?, ?, ?, 'document_enrichment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, newId('llmrun'), workspaceId, versionId, config.llmEndpoint, config.llmModel,
    result.promptVersion || DOCUMENT_TASK.version, inputSha256, result.status, JSON.stringify({ ...result.proposal, ...output }),
    result.error, durationMs, now, now);
  }
}

function stillCurrent(database, payload, config, settings, previous = null) {
  const latest = previous ? activeDocumentModel(config) : settings;
  if (!latest || latest.llmEndpoint !== settings.llmEndpoint || latest.llmModel !== settings.llmModel) return null;
  // Avoid a second full-text read under the write lock if SQLite saw no
  // changes during inference. data_version tracks other connections only.
  const revision = database.get(`SELECT total_changes() AS localWrites, data_version AS otherWrites
    FROM pragma_data_version`);
  if (previous && previous.localWrites === revision.localWrites && previous.otherWrites === revision.otherWrites) {
    return previous;
  }
  const source = analysisSource(database, payload.workspaceId, payload.versionId);
  return source && source.hash === payload.hash && source.type === payload.type ? { ...source, ...revision } : null;
}

function cancel(database, job) {
  database.run(`UPDATE jobs SET status = 'cancelled', locked_by = NULL, lease_until = NULL, updated_at = ?
    WHERE id = ? AND status = 'running' AND locked_by = ? AND attempts = ?`,
  new Date().toISOString(), job.id, job.locked_by, job.attempts);
  return { status: 'skipped' };
}

export async function processDocumentAnalysisJob(database, job, logger, config, { fetchImpl = fetch } = {}) {
  const payload = JSON.parse(job.payload_json);
  const settings = activeDocumentModel(config);
  const started = Date.now();
  const leaseMs = Math.max((config.workerLeaseSeconds || 120) * 1000, (settings?.llmTimeoutMs || 45_000) + 30_000);
  const fence = [job.id, job.locked_by, job.attempts, job.payload_json];
  const owner = "id = ? AND status = 'running' AND locked_by = ? AND attempts = ? AND payload_json = ? AND lease_until > ?";
  const retained = database.run(`UPDATE jobs SET lease_until = ? WHERE ${owner}`,
    new Date(started + leaseMs).toISOString(), ...fence, new Date(started).toISOString());
  if (!retained.changes) return { status: 'skipped' };
  const source = stillCurrent(database, payload, config, settings);
  if (!source) return cancel(database, job);
  let chunk;
  let result;
  let projectMemory = null;
  try {
    const input = payload.endOffset ? source.text.slice(0, payload.endOffset) : source.text;
    const taskId = source.type === 'department_protocol'
      ? 'protocol-extract-v1'
      : directiveTypes.includes(source.type) ? 'directive-v3' : 'document-extract-v1';
    const contextSize = Number(settings?.llmContextSize || 8192);
    const maxMemoryChars = Math.max(0, Math.min(1800, Math.floor((contextSize - 2200) * 0.3)));
    projectMemory = maxMemoryChars >= 120
      ? selectMemoryForTask(database, payload.workspaceId, {
        taskId,
        text: input.slice(payload.offset || 0, (payload.offset || 0) + 800),
        maxChars: maxMemoryChars
      })
      : null;
    chunk = documentChunk(input, payload.offset, settings, payload.startLine, projectMemory);
    result = await analyze({ type: source.type, chunk, config: settings, fetchImpl, projectMemory });
  } catch (error) {
    const code = error?.message === 'llm_context_too_small' ? error.message
      : ['local_llm_invalid_response', 'local_llm_timeout'].includes(error?.code) ? error.code : 'local_llm_failed';
    result = { status: 'failed', items: [], error: code };
  }

  return database.transaction(() => {
    const now = new Date().toISOString();
    if (!database.get(`SELECT 1 FROM jobs WHERE ${owner}`, ...fence, now)) return { status: 'skipped' };
    if (!stillCurrent(database, payload, config, settings, source)) return cancel(database, job);
    if (!chunk || unavailable.test(result.error)) {
      failJob(database, job, new Error(result.error));
      // A managed server can answer 503 while the weights are still loading.
      // Keep the final automatic attempt outside the startup window.
      if (job.attempts === job.max_attempts - 1 && unavailable.test(result.error)) {
        const warmup = new Date(Date.now() + (config.llmStartTimeoutSeconds || 180) * 1000).toISOString();
        database.run('UPDATE jobs SET available_at = MAX(available_at, ?) WHERE id = ?', warmup, job.id);
      }
      return { status: job.attempts < job.max_attempts ? 'retry' : 'failed' };
    }
    recordChunk(database, payload, chunk, result, settings, Date.now() - started, now, projectMemory);
    const done = chunk.endOffset === (payload.endOffset ?? source.text.length);
    if (done && !payload.remaining?.length) {
      completeJob(database, job.id, now);
    } else {
      // Commit one chunk and its continuation together. Yield the single
      // inference slot between chunks so another source can be analyzed.
      if (done) Object.assign(payload, payload.remaining.shift());
      else {
        payload.offset = chunk.endOffset;
        payload.startLine = chunk.nextLine;
      }
      database.run(`UPDATE jobs SET status = 'queued', payload_json = ?, attempts = 0,
        locked_by = NULL, lease_until = NULL, last_error = NULL, updated_at = ?, available_at = ? WHERE id = ?`,
      JSON.stringify(payload), now, new Date(Date.now() + 100).toISOString(), job.id);
    }
    logger?.info?.('document analysis chunk processed', { versionId: payload.versionId,
      offset: chunk.offset, status: result.status, excerpts: result.items.length });
    return { status: result.status };
  });
}

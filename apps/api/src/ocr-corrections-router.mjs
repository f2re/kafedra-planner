import { AppError } from '../../../packages/core/src/errors.mjs';
import { assertObjectAccess } from '../../../packages/access-control/src/service.mjs';
import { canManageDocument, canManageLifecycle } from '../../../packages/lifecycle/src/service.mjs';
import { activeDocumentModel, queueDocumentAnalysis } from '../../../packages/ai/src/document-analysis.mjs';
import { inspectOcrLine, suggestOcrCorrections } from '../../../packages/ai/src/ocr-corrections.mjs';
import { selectMemoryForTask } from '../../../packages/ai/src/project-memory.mjs';
import {
  correctionHistory, correctionSource, ocrLocations, saveOcrCorrection
} from '../../../packages/storage/src/ocr-corrections.mjs';
import { readJson, sendJson } from './http-utils.mjs';

function workspace(database, request) {
  if (request.auth?.workspaceId) return request.auth.workspaceId;
  const key = request.headers['x-workspace-id'];
  const row = key ? database.get('SELECT id FROM workspaces WHERE id = ? OR code = ?', key, key)
    : database.get('SELECT id FROM workspaces ORDER BY created_at LIMIT 1');
  if (!row) throw new AppError('workspace_not_found', 'Рабочая область не найдена.', 404);
  return row.id;
}

function snapshot(db, ws, context, documentId, config) {
  const source = correctionSource(db, ws, documentId);
  const canEdit = source.active && canManageDocument(db, ws, context, documentId);
  const locations = ocrLocations(db, source);
  const rows = [];
  source.lines.forEach((original, i) => {
    const line = i + 1;
    const value = source.changes.get(line) ?? original;
    if (!original.trim() && value === original) return;
    const location = locations.get(line);
    const { suspicious, marks, suggestion } = inspectOcrLine(original, location);
    rows.push({
      line, original, text: value, page: location?.page, suspicious, marks,
      suggestion: canEdit && original === value ? suggestion : null
    });
  });
  return { versionId: source.versionId, versionNo: source.versionNo, revision: source.revision,
    title: source.title, canEdit, modelReady: canEdit && Boolean(activeDocumentModel(config)), rows,
    history: correctionHistory(db, ws, source) };
}

function inferenceRows(db, ws, documentId, body) {
  const source = correctionSource(db, ws, documentId, body);
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 6 ||
      body.lines.some(line => !Number.isInteger(line) || line < 1 || line > source.lines.length)) {
    throw new AppError('ocr_selection_invalid', 'Выберите от одной до шести строк текста.', 400);
  }
  const locations = ocrLocations(db, source, body.lines);
  return [...new Set(body.lines)].map(line => {
    const text = source.changes.get(line) ?? source.lines[line - 1];
    return { line, text, candidates: inspectOcrLine(text, locations.get(line), body.manual === true).candidates };
  });
}

export function createOcrCorrectionsRouter({ database, config }) {
  return async (request, response, url) => {
    const match = url.pathname.match(/^\/api\/documents\/([^/]+)\/ocr-corrections(\/suggest)?$/u);
    if (!match || (match[2] ? request.method !== 'POST' : !['GET', 'PATCH'].includes(request.method))) return false;
    const ws = workspace(database, request);
    const id = decodeURIComponent(match[1]);
    const context = request.auth;
    const check = action => {
      const access = assertObjectAccess(database, ws, context, 'document', id, action);
      if (action === 'edit' && !canManageLifecycle(access)) {
        throw new AppError('ocr_document_access', 'Нет права редактировать весь документ.', 403);
      }
    };
    if (request.method === 'GET') {
      const data = database.transaction(() => {
        check('read');
        return snapshot(database, ws, context, id, config);
      }, 'DEFERRED');
      sendJson(response, 200, data);
      return true;
    }
    const body = await readJson(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError('ocr_invalid_request', 'Проверьте данные правки.', 400);
    }
    if (request.method === 'PATCH') {
      const result = database.transaction(() => {
        check('edit');
        return saveOcrCorrection(database, ws, id, body, context?.personId);
      });
      if (result.revision !== body.revision) {
        try {
          queueDocumentAnalysis(database, ws, result.versionId, config);
        } catch {
          result.analysisDelayed = true;
        }
      }
      sendJson(response, 200, result);
      return true;
    }
    const rows = database.transaction(() => {
      check('edit');
      return inferenceRows(database, ws, id, body);
    }, 'DEFERRED');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    try {
      const projectMemory = selectMemoryForTask(database, ws, {
        taskId: 'ocr-corrections',
        text: rows.map((row) => row.text).join('\n').slice(0, 800)
      });
      const result = await suggestOcrCorrections({
        rows,
        config: activeDocumentModel(config) || {},
        signal: controller.signal,
        projectMemory
      });
      if (!response.destroyed) {
        check('edit');
        correctionSource(database, ws, id, body);
        sendJson(response, 200, { ...result, revision: body.revision });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off('close', cancel);
    }
    return true;
  };
}

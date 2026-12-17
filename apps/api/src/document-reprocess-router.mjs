import { AppError } from '../../../packages/core/src/errors.mjs';
import { assertObjectAccess, resolveObjectAccess } from '../../../packages/access-control/src/service.mjs';
import {
  activeDocumentModel, analysisEligible, documentAnalysis, retryDocumentAnalysis
} from '../../../packages/ai/src/document-analysis.mjs';
import { requestDocumentReprocess } from '../../../packages/storage/src/documents.mjs';
import { sendJson } from './http-utils.mjs';

function workspaceId(database, request) {
  if (request.auth?.workspaceId) return request.auth.workspaceId;
  const requested = request.headers['x-workspace-id'];
  if (typeof requested === 'string') {
    return database.get('SELECT id FROM workspaces WHERE id = ? OR code = ?', requested, requested)?.id || null;
  }
  return database.get('SELECT id FROM workspaces ORDER BY created_at LIMIT 1')?.id || null;
}

function analysisSnapshot(database, config, request, url, workspace, documentId) {
  const retry = request.method === 'POST';
  const access = assertObjectAccess(database, workspace, request.auth, 'document', documentId, retry ? 'edit' : 'read');
  const versionId = access.object.source_version_id;
  const expected = url.searchParams.get('versionId');
  if ((retry || expected !== null) && expected !== versionId) {
    throw new AppError('document_version_changed', 'Версия документа изменилась. Откройте карточку заново.', 409);
  }
  const source = database.get(`
    SELECT dv.version_no, dv.processing_status, d.lifecycle_status
    FROM documents d JOIN document_versions dv ON dv.id = d.current_version_id AND dv.document_id = d.id
    WHERE d.workspace_id = ? AND d.id = ? AND dv.id = ?
  `, workspace, documentId, versionId);
  if (!source) throw new AppError('document_not_found', 'Документ не найден.', 404);
  const archived = source.lifecycle_status !== 'active';
  if (retry && archived) throw new AppError('document_inactive', 'Сначала восстановите документ.', 409);
  const result = { versionId, versionNo: source.version_no, processingStatus: source.processing_status,
    documentAnalysis: null, canRetry: false };
  // OCR may be running again for the same immutable file. Never show a previous
  // set of line numbers as if it referred to the text currently being extracted.
  if (!['processed', 'needs_review'].includes(source.processing_status)) {
    if (retry) throw new AppError('document_analysis_unavailable', 'Разбор возможен после распознавания текста.', 409);
    if (!archived && ['queued', 'extracting'].includes(source.processing_status) && activeDocumentModel(config)) {
      result.documentAnalysis = { status: 'extracting', items: [] };
    }
    return result;
  }

  const analysis = retry
    ? retryDocumentAnalysis(database, workspace, versionId, config)
    : documentAnalysis(database, workspace, versionId);
  result.documentAnalysis = analysis;
  if (archived) {
    if (analysis && !analysis.completedAt) {
      result.documentAnalysis = analysis.items.length ? { ...analysis, status: 'archived' } : null;
    }
    return result;
  }
  if (analysis?.status === 'completed') return result;
  const local = Boolean(activeDocumentModel(config));
  if (!analysis) {
    if (analysisEligible(database, workspace, versionId)) {
      result.documentAnalysis = { status: local ? 'waiting' : 'disabled', items: [] };
    }
  } else if (['failed', 'partial'].includes(analysis.status)) {
    result.canRetry = local && analysisEligible(database, workspace, versionId)
      && resolveObjectAccess(database, workspace, request.auth, 'document', documentId, 'edit').allowed;
  } else if (!local) {
    result.documentAnalysis = { ...analysis, status: 'disabled' };
  }
  return result;
}

export function createDocumentReprocessRouter({ database, config }) {
  return async function documentReprocessRouter(request, response, url) {
    if (!['GET', 'POST'].includes(request.method)) return false;
    const match = url.pathname.match(/^\/api\/documents\/([^/]+)\/(reprocess|analysis)$/u);
    if (!match || (match[2] === 'reprocess' && request.method !== 'POST')) return false;

    const workspace = workspaceId(database, request);
    if (!workspace) throw new AppError('workspace_not_found', 'Рабочая область не найдена.', 404);
    const documentId = decodeURIComponent(match[1]);
    if (match[2] === 'analysis') {
      const snapshot = database.transaction(() => analysisSnapshot(database, config, request, url, workspace, documentId),
        request.method === 'GET' ? 'DEFERRED' : 'IMMEDIATE');
      sendJson(response, 200, snapshot);
      return true;
    }
    if (request.auth?.enabled) {
      assertObjectAccess(database, workspace, request.auth, 'document', documentId, 'edit');
    }
    const result = database.transaction(() => {
      const source = database.get('SELECT lifecycle_status FROM documents WHERE workspace_id = ? AND id = ?', workspace, documentId);
      if (source && source.lifecycle_status !== 'active') {
        throw new AppError('document_inactive', 'Сначала восстановите документ.', 409);
      }
      return requestDocumentReprocess(database, { workspaceId: workspace, documentId });
    });
    if (!result) throw new AppError('document_not_found', 'Документ не найден.', 404);
    sendJson(response, result.duplicateRequest ? 200 : 202, result);
    return true;
  };
}

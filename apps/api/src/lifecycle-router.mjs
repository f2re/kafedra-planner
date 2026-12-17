import { AppError } from '../../../packages/core/src/errors.mjs';
import { assertObjectAccess, resolveObjectAccess } from '../../../packages/access-control/src/service.mjs';
import { assertPlanAccess, resolvePlanAccess } from '../../../packages/plans/src/access.mjs';
import { listPlans, workingPlan } from '../../../packages/plans/src/queries.mjs';
import { getDocument } from '../../../packages/storage/src/documents.mjs';
import {
  archiveDocument,
  archivePlan,
  canManageLifecycle,
  changeDirectiveLifecycle,
  directiveImpact,
  moveToTrash,
  documentImpact,
  planImpact,
  restoreDocument,
  restorePlan,
  updateDocumentMetadata,
  updatePlanMetadata
} from '../../../packages/lifecycle/src/service.mjs';
import { readJson, sendJson } from './http-utils.mjs';

function workspaceOf(database, request) {
  if (request.auth?.workspaceId) {
    const workspace = database.get('SELECT * FROM workspaces WHERE id = ?', request.auth.workspaceId);
    if (workspace) return workspace;
  }
  const requested = request.headers['x-workspace-id'];
  if (typeof requested === 'string') {
    const workspace = database.get('SELECT * FROM workspaces WHERE id = ? OR code = ?', requested, requested);
    if (workspace) return workspace;
  }
  const workspace = database.get('SELECT * FROM workspaces ORDER BY created_at LIMIT 1');
  if (!workspace) throw new AppError('workspace_not_initialized', 'Рабочее пространство не создано.', 500);
  return workspace;
}

function integerParam(value, fallback, max = 1000) {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, parsed));
}

function planFilters(url, limit, status) {
  return {
    q: url.searchParams.get('q') || '',
    kind: url.searchParams.get('kind') || '',
    periodKind: url.searchParams.get('periodKind') || '',
    periodKey: url.searchParams.get('periodKey') || '',
    ownerPersonId: url.searchParams.get('ownerPersonId') || '',
    responsible: url.searchParams.get('responsible') || '',
    direction: url.searchParams.get('direction') || '',
    status,
    limit
  };
}

function facetValues(items, field) {
  const counts = new Map();
  for (const item of items) {
    const values = field === 'directions'
      ? String(item.directions || '').split(',').filter(Boolean)
      : [item[field]].filter(Boolean);
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'ru'))
    .map(([value, count]) => ({ value, count }));
}

function lifecycleFilter(value) {
  return ['active', 'archived', 'deleted', 'all'].includes(value) ? value : 'active';
}

function listDocuments(database, workspaceId, { lifecycle = 'active', q = '', limit = 100 } = {}) {
  const clauses = ['d.workspace_id = ?'];
  const params = [workspaceId];
  if (lifecycle !== 'all') {
    clauses.push("COALESCE(d.lifecycle_status, 'active') = ?");
    params.push(lifecycle);
  }
  if (q) {
    clauses.push('(d.title LIKE ? OR dv.original_name LIKE ? OR d.document_type LIKE ?)');
    const search = `%${q}%`;
    params.push(search, search, search);
  }
  params.push(limit);
  return database.all(`
    SELECT
      d.id, d.title, d.document_type, d.status, d.lifecycle_status,
      d.archived_at, d.archive_reason, d.replacement_document_id,
      d.created_at, d.updated_at,
      dv.id AS version_id, dv.original_name, dv.media_type, dv.detected_format,
      dv.processing_status, dv.extraction_error, dv.structure_status,
      dv.ocr_status, dv.ocr_engine, dv.ocr_languages, dv.ocr_confidence, dv.ocr_error,
      dv.preview_status, dv.preview_media_type, dv.preview_error,
      fb.size_bytes, fb.sha256
    FROM documents d
    JOIN document_versions dv ON dv.id = d.current_version_id
    JOIN file_blobs fb ON fb.sha256 = dv.blob_sha256
    WHERE ${clauses.join(' AND ')}
    ORDER BY d.updated_at DESC
    LIMIT ?
  `, ...params);
}

function enrichDocument(database, workspaceId, context, document) {
  if (!document) return null;
  const access = resolveObjectAccess(database, workspaceId, context, 'document', document.id, 'edit');
  const replacement = document.replacement_document_id && resolveObjectAccess(
    database, workspaceId, context, 'document', document.replacement_document_id, 'read'
  ).allowed
    ? database.get(`
        SELECT id, title, document_type, lifecycle_status
        FROM documents WHERE workspace_id = ? AND id = ?
      `, workspaceId, document.replacement_document_id)
    : null;
  return {
    ...document, lifecycle_status: document.lifecycle_status || 'active',
    replacement_document_id: replacement?.id || null, replacement_title: replacement?.title || null, replacement,
    canManage: canManageLifecycle(access), canEdit: access.allowed && document.lifecycle_status === 'active'
  };
}

function enrichPlan(database, workspaceId, context, plan) {
  if (!plan) return null;
  const access = resolvePlanAccess(database, workspaceId, context, plan.id, 'edit');
  const sourceActive = !plan.source_document_version_id || plan.source_lifecycle_status === 'active';
  const replacement = plan.replacement_plan_id && resolvePlanAccess(
    database, workspaceId, context, plan.replacement_plan_id, 'read'
  ).allowed
    ? database.get(`
        SELECT id, title, plan_kind, period_key, status
        FROM plans WHERE workspace_id = ? AND id = ?
      `, workspaceId, plan.replacement_plan_id)
    : null;
  return {
    ...plan,
    lifecycle_status: plan.status, replacement_plan_id: replacement?.id || null,
    replacement_title: replacement?.title || null, replacement,
    canManage: sourceActive && canManageLifecycle(access), canEdit: sourceActive && access.allowed && plan.status === 'active'
  };
}

export function createLifecycleRouter({ database }) {
  return async function routeLifecycle(request, response, url) {
    const method = request.method || 'GET';
    const path = url.pathname;
    const workspace = workspaceOf(database, request);
    const context = request.auth;
    const actorPersonId = context?.personId || null;

    if (method === 'GET' && path === '/api/documents') {
      const lifecycle = lifecycleFilter(url.searchParams.get('lifecycle') || 'active');
      const limit = integerParam(url.searchParams.get('limit'), 100, 1000);
      const candidates = listDocuments(database, workspace.id, {
        lifecycle,
        q: String(url.searchParams.get('q') || '').trim(),
        limit: Math.min(4000, limit * 4)
      });
      const items = candidates.filter((item) =>
        resolveObjectAccess(database, workspace.id, context, 'document', item.id, 'read').allowed
      ).slice(0, limit).map(item => enrichDocument(database, workspace.id, context, item));
      return sendJson(response, 200, { items, lifecycle });
    }

    const operation = path.match(/^\/api\/(documents|plans|directive-archive)\/([^/]+)\/(impact|archive|delete|restore)$/u);
    if (operation && method === (operation[3] === 'impact' ? 'GET' : 'POST')) {
      const [, collection, encodedId, action] = operation;
      const id = decodeURIComponent(encodedId);
      const kind = collection === 'plans' ? 'plan' : collection === 'documents' ? 'document' : 'directive';
      const body = method === 'POST' ? await readJson(request) : {};
      const result = database.transaction(() => {
        const access = kind === 'plan'
          ? assertPlanAccess(database, workspace.id, context, id, 'edit')
          : assertObjectAccess(database, workspace.id, context, kind, id, 'edit');
        if (!canManageLifecycle(access)) {
          throw new AppError('lifecycle_access_forbidden', 'Нет права изменять состояние всей записи.', 403);
        }
        if (kind === 'plan' && access.plan?.source_document_id) {
          const source = database.get('SELECT lifecycle_status FROM documents WHERE id = ? AND workspace_id = ?',
            access.plan.source_document_id, workspace.id);
          if (source?.lifecycle_status !== 'active') {
            throw new AppError('source_inactive', 'Сначала восстановите исходник в разделе «Документы».', 409);
          }
        }
        if (action === 'impact') {
          return { document: documentImpact, plan: planImpact, directive: directiveImpact }[kind](database, workspace.id, id);
        }
        if (body?.expectedStatus) {
          const table = { plan: 'plans', directive: 'directives', document: 'documents' }[kind];
          const field = kind === 'document' ? 'lifecycle_status' : 'status';
          const current = database.get(`SELECT ${field} AS status FROM ${table} WHERE id = ? AND workspace_id = ?`, id, workspace.id);
          const target = { restore: 'active', archive: 'archived', delete: 'deleted' }[action];
          if (current.status !== target && current.status !== body.expectedStatus) {
            throw new AppError('lifecycle_changed', 'Состояние записи изменилось. Обновите список.', 409);
          }
        }
        if (kind === 'directive') return changeDirectiveLifecycle(database, workspace.id, id, action, actorPersonId);
        const isPlan = kind === 'plan';
        const enrich = isPlan ? enrichPlan : enrichDocument;
        let row;
        if (action === 'delete') {
          row = moveToTrash(database, workspace.id, kind, id, actorPersonId);
        } else if (action === 'restore') {
          row = (isPlan ? restorePlan : restoreDocument)(database, workspace.id, id, actorPersonId);
        } else {
          const replacementId = String((isPlan ? body?.replacementPlanId : body?.replacementDocumentId) || '').trim();
          if (replacementId && isPlan) assertPlanAccess(database, workspace.id, context, replacementId, 'read');
          if (replacementId && !isPlan) assertObjectAccess(database, workspace.id, context, kind, replacementId, 'read');
          row = (isPlan ? archivePlan : archiveDocument)(database, workspace.id, id, body || {}, actorPersonId);
        }
        return enrich(database, workspace.id, context, row);
      }, action === 'impact' ? 'DEFERRED' : 'IMMEDIATE');
      return sendJson(response, 200, result);
    }

    const documentMatch = path.match(/^\/api\/documents\/([^/]+)$/u);
    if (documentMatch && ['GET', 'PATCH'].includes(method)) {
      const documentId = decodeURIComponent(documentMatch[1]);
      const body = method === 'PATCH' ? await readJson(request) : null;
      assertObjectAccess(database, workspace.id, context, 'document', documentId, method === 'GET' ? 'read' : 'edit');
      if (method === 'PATCH') {
        updateDocumentMetadata(database, workspace.id, documentId, body || {}, actorPersonId);
      }
      const document = getDocument(database, workspace.id, documentId);
      if (!document) throw new AppError('document_not_found', 'Документ не найден.', 404);
      return sendJson(response, 200, enrichDocument(database, workspace.id, context, document));
    }

    if (method === 'GET' && path === '/api/plans') {
      const lifecycle = lifecycleFilter(url.searchParams.get('status') || 'active');
      const limit = integerParam(url.searchParams.get('limit'), 300, 1000);
      const status = lifecycle;
      const candidates = listPlans(database, workspace.id, planFilters(url, Math.min(3000, limit * 6), status));
      const readable = candidates.filter((item) =>
        resolvePlanAccess(database, workspace.id, context, item.id, 'read').allowed
      );
      const items = readable.slice(0, limit).map((item) => enrichPlan(database, workspace.id, context, item));
      return sendJson(response, 200, {
        items,
        lifecycle,
        facets: {
          kinds: facetValues(readable, 'plan_kind'),
          periods: facetValues(readable, 'period_key'),
          directions: facetValues(readable, 'directions')
        }
      });
    }

    const planMatch = path.match(/^\/api\/plans\/([^/]+)$/u);
    if (planMatch && ['GET', 'PATCH'].includes(method)) {
      const planId = decodeURIComponent(planMatch[1]);
      const body = method === 'PATCH' ? await readJson(request) : null;
      assertPlanAccess(database, workspace.id, context, planId, method === 'GET' ? 'read' : 'edit');
      if (method === 'PATCH') {
        updatePlanMetadata(database, workspace.id, planId, body || {}, actorPersonId);
      }
      const plan = workingPlan(database, workspace.id, planId);
      if (!plan) throw new AppError('plan_not_found', 'План не найден.', 404);
      return sendJson(response, 200, enrichPlan(database, workspace.id, context, plan));
    }

    return false;
  };
}

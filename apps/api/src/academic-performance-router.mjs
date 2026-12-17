import { AppError } from '../../../packages/core/src/errors.mjs';
import { canManageDocument } from '../../../packages/lifecycle/src/service.mjs';
import { loadLlmSettings } from '../../../packages/ai/src/llm-config-store.mjs';
import { selectMemoryForTask } from '../../../packages/ai/src/project-memory.mjs';
import { assertObjectAccess, resolveObjectAccess } from '../../../packages/access-control/src/service.mjs';
import {
  academicDisciplineDetails,
  academicHierarchy,
  academicRestoreTarget,
  analyzeAcademicPerformance,
  archiveAcademicImport,
  getAcademicImport,
  importAcademicPerformance,
  listAcademicImports,
  restoreAcademicImport
} from '../../../packages/academic-performance/src/service.mjs';
import {
  academicPeriodTotals,
  academicReportExport
} from '../../../packages/academic-performance/src/report.mjs';
import { readJson, sendJson } from './http-utils.mjs';

function workspaceId(database, request) {
  if (request.auth?.workspaceId) return request.auth.workspaceId;
  const requested = request.headers['x-workspace-id'];
  if (typeof requested === 'string') {
    return database.get('SELECT id FROM workspaces WHERE id = ? OR code = ?', requested, requested)?.id || null;
  }
  return database.get('SELECT id FROM workspaces ORDER BY created_at LIMIT 1')?.id || null;
}

function withRights(database, workspace, context, run) {
  const source = run.source_document_id;
  const canEdit = !context.enabled || resolveObjectAccess(database, workspace, context, 'document', source, 'edit').allowed;
  const canManage = !context.enabled || canManageDocument(database, workspace, context, source);
  return { ...run, canEdit, canManage,
    restoreWillReplace: canManage ? academicRestoreTarget(database, workspace, run, context) : null };
}

function requireReadableRun(database, workspace, context, importId) {
  const run = getAcademicImport(database, workspace, importId);
  if (!run) throw new AppError('academic_import_not_found', 'Ведомость не найдена.', 404);
  assertObjectAccess(database, workspace, context, 'document', run.source_document_id, 'read');
  return withRights(database, workspace, context, run);
}

function filteredAccessibleRuns(database, workspace, context, url, { includeHistory = false } = {}) {
  return listAcademicImports(database, workspace, {
    includeHistory,
    academicYear: url.searchParams.get('academicYear') || null,
    semester: url.searchParams.get('semester') || null,
    groupCode: url.searchParams.get('groupCode') || null,
    limit: url.searchParams.get('limit') || 500
  }).filter(run => !context.enabled ||
    resolveObjectAccess(database, workspace, context, 'document', run.source_document_id, 'read').allowed)
    .map(run => withRights(database, workspace, context, run));
}


function requestedImportIds(url) {
  const values = [
    ...url.searchParams.getAll('importId'),
    ...(url.searchParams.get('importIds') || '').split(',')
  ];
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

function selectedAccessibleRuns(database, workspace, context, url) {
  const runs = filteredAccessibleRuns(database, workspace, context, url);
  const requested = requestedImportIds(url);
  if (!requested.length) return runs;
  const allowed = new Set(requested);
  return runs.filter((run) => allowed.has(run.id));
}

function safeFilePart(value, fallback) {
  return String(value || fallback)
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80) || fallback;
}

function exportFilename(runs, extension) {
  if (runs.length === 1) {
    const run = runs[0];
    return `uspevaemost-${safeFilePart(run.academic_year.replace('/', '-'), 'period')}-${safeFilePart(run.group_code, 'group')}.${extension}`;
  }
  return `uspevaemost-svodnaya.${extension}`;
}

function sendExport(response, output, fileName) {
  response.writeHead(200, {
    'content-type': output.mediaType,
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    'content-length': Buffer.byteLength(output.body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(output.body);
}

export function createAcademicPerformanceRouter({ database, config = {} }) {
  return async function routeAcademicPerformance(request, response, url) {
    const path = url.pathname;
    if (!path.startsWith('/api/academic-performance')) return false;
    const workspace = workspaceId(database, request);
    if (!workspace) {
      throw new AppError('workspace_not_initialized', 'Рабочее пространство не создано.', 500);
    }
    const context = request.auth || { enabled: false };
    const actorPersonId = context.personId || null;
    const method = request.method || 'GET';

    if (path === '/api/academic-performance' && method === 'GET') {
      const includeHistory = url.searchParams.get('includeHistory') === '1';
      const items = filteredAccessibleRuns(database, workspace, context, url, { includeHistory });
      const current = items.filter((run) => run.is_current && run.lifecycle_status === 'active');
      return sendJson(response, 200, {
        items,
        hierarchy: academicHierarchy(current)
      });
    }

    if (path === '/api/academic-performance/analyze' && method === 'POST') {
      const body = await readJson(request);
      if (!body.documentId) {
        throw new AppError('academic_document_required', 'Выберите ведомость.', 400);
      }
      assertObjectAccess(database, workspace, context, 'document', body.documentId, 'read');
      const projectMemory = selectMemoryForTask(database, workspace, {
        taskId: 'academic-layout',
        direction: 'education'
      });
      const analysis = await analyzeAcademicPerformance(database, workspace, body.documentId,
        { ...config, ...loadLlmSettings(config.dataDir, config), projectMemory });
      assertObjectAccess(database, workspace, context, 'document', body.documentId, 'read');
      return sendJson(response, 200, analysis);
    }

    if (path === '/api/academic-performance' && method === 'POST') {
      const body = await readJson(request);
      if (!body.documentId) {
        throw new AppError('academic_document_required', 'Выберите ведомость.', 400);
      }
      assertObjectAccess(database, workspace, context, 'document', body.documentId, 'edit');
      const result = await importAcademicPerformance(database, workspace, body, actorPersonId, context);
      return sendJson(
        response,
        result.processing_status === 'completed_with_review' ? 207 : 201,
        withRights(database, workspace, context, result),
        { location: `/api/academic-performance/${result.id}` }
      );
    }

    if (path === '/api/academic-performance/totals' && method === 'GET') {
      const runs = selectedAccessibleRuns(database, workspace, context, url);
      return sendJson(response, 200, academicPeriodTotals(database, workspace, {
        importIds: runs.map((run) => run.id)
      }));
    }

    if (path === '/api/academic-performance/export' && method === 'GET') {
      const runs = selectedAccessibleRuns(database, workspace, context, url);
      const format = url.searchParams.get('format') || 'csv';
      const output = academicReportExport(database, workspace, runs.map((run) => run.id), format);
      sendExport(response, output, exportFilename(runs, output.extension));
      return true;
    }

    const disciplineMatch = path.match(/^\/api\/academic-performance\/([^/]+)\/disciplines\/([^/]+)$/u);
    if (disciplineMatch && method === 'GET') {
      const importId = decodeURIComponent(disciplineMatch[1]);
      const run = requireReadableRun(database, workspace, context, importId);
      const detail = academicDisciplineDetails(database, workspace, importId, decodeURIComponent(disciplineMatch[2]));
      return sendJson(response, 200, { ...detail, run });
    }

    const actionMatch = path.match(/^\/api\/academic-performance\/([^/]+)\/(archive|delete|restore)$/u);
    if (actionMatch && method === 'POST') {
      const importId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      const body = await readJson(request);
      const run = requireReadableRun(database, workspace, context, importId);
      if (!run.canManage) throw new AppError('academic_access_forbidden', 'Нет права управлять ведомостью.', 403);
      const result = action === 'restore'
        ? restoreAcademicImport(database, workspace, importId, actorPersonId, context, body.replaceCurrent)
        : archiveAcademicImport(database, workspace, importId, actorPersonId, body.reason || null, action === 'delete');
      return sendJson(response, 200, withRights(database, workspace, context, result));
    }

    const detailMatch = path.match(/^\/api\/academic-performance\/([^/]+)$/u);
    if (detailMatch && method === 'GET') {
      return sendJson(
        response,
        200,
        requireReadableRun(database, workspace, context, decodeURIComponent(detailMatch[1]))
      );
    }

    return false;
  };
}

import { markPendingSheets } from '../../../packages/directive-archive/src/circulation.mjs';
import { routeCirculation } from './circulation-router.mjs';
import { basename } from 'node:path';
import { AppError } from '../../../packages/core/src/errors.mjs';
import { detectFormat } from '../../../packages/document-intake/src/formats.mjs';
import { storeIncomingStream } from '../../../packages/document-intake/src/blob-store.mjs';
import { registerDocument } from '../../../packages/storage/src/documents.mjs';
import { directiveByHash, directiveKindKey } from '../../../packages/directive-archive/src/identity.mjs';
import { withPointAccess, updatePoint, pointSuggestion } from '../../../packages/directive-archive/src/points.mjs';
import { canManageDirective, canManageDocument } from '../../../packages/lifecycle/src/service.mjs';
import { markArchiveCopies } from '../../../packages/directive-archive/src/copies.mjs';
import { materializeDirectivePoints } from '../../../packages/work-management/src/service.mjs';
import {
  assertObjectAccess,
  ensureObjectPolicy,
  resolveObjectAccess
} from '../../../packages/access-control/src/service.mjs';
import {
  attachDirectiveMaterial,
  createDirectiveArchiveEntry,
  detachDirectiveMaterial,
  getDirectiveArchiveEntry,
  getDirectiveMaterialFile,
  listDirectiveArchive,
  updateDirectiveArchiveEntry
} from '../../../packages/directive-archive/src/service.mjs';
import { readJson, requireHeader, sendFile, sendJson } from './http-utils.mjs';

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

function decodeHeaderValue(value) {
  if (typeof value !== 'string') return '';
  try { return decodeURIComponent(value); } catch { return value; }
}

function header(request, name) {
  return decodeHeaderValue(String(request.headers[name.toLowerCase()] || '')).trim();
}

function integerParam(value, fallback = 300, max = 1000) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, parsed));
}

function archiveFilters(url) {
  return {
    q: url.searchParams.get('q') || '',
    from: url.searchParams.get('from') || '',
    to: url.searchParams.get('to') || '',
    kind: url.searchParams.get('kind') || '',
    direction: url.searchParams.get('direction') || '',
    status: url.searchParams.get('status') || '',
    report: url.searchParams.get('report') || '',
    limit: integerParam(url.searchParams.get('limit'))
  };
}

function mappedError(error) {
  const code = String(error?.message || error);
  const known = {
    directive_identity_conflict: ['На эту дату уже есть другой файл с тем же видом и номером. Проверьте реквизиты и укажите, кем издан документ.', 409],
    directive_date_invalid: ['Дата должна быть в формате ГГГГ-ММ-ДД.', 400],
    directive_source_not_found: ['Исходный документ распоряжения не найден.', 404],
    directive_title_required: ['Укажите название распоряжения.', 400],
    directive_material_document_not_found: ['Отчётный документ не найден.', 404],
    directive_material_assignment_invalid: ['Выбранное поручение не относится к этому распоряжению.', 400],
    directive_material_title_required: ['Укажите название отчётного материала.', 400]
  };
  if (!known[code]) return error;
  return new AppError(code, known[code][0], known[code][1]);
}

function assertDirectiveAccess(database, workspaceId, context, directiveId, action = 'read') {
  if (context?.enabled) assertObjectAccess(database, workspaceId, context, 'directive', directiveId, action);
  if (action === 'edit') {
    const record = database.get(`SELECT d.status, doc.lifecycle_status FROM directives d
      JOIN document_versions dv ON dv.id = d.source_document_version_id
      JOIN documents doc ON doc.id = dv.document_id
      WHERE d.workspace_id = ? AND d.id = ?`, workspaceId, directiveId);
    if (!record) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
    if (record.status !== 'active' || record.lifecycle_status !== 'active') {
      throw new AppError('directive_inactive', 'Сначала верните распоряжение и исходник в работу.', 409);
    }
  }
}

function archivePermissions(db, ws, context, item) {
  const active = item.status === 'active' && (!item.source_lifecycle_status || item.source_lifecycle_status === 'active');
  return {
    canManage: item.source_lifecycle_status === 'active' && (!context?.enabled || canManageDirective(db, ws, context, item.id)),
    canEdit: active && (!context?.enabled || resolveObjectAccess(db, ws, context, 'directive', item.id, 'edit').allowed),
    canCorrectText: active && canManageDocument(db, ws, context, item.source_document_id)
  };
}

function presentEntry(db, ws, context, item) {
  const result = withPointAccess(db, ws, context, item);
  if (item.source_processing_status === 'extracting') {
    const progress = db.get(`SELECT json_extract(result_json, '$.ocrProgress') AS data
      FROM extraction_runs WHERE document_version_id = ? AND status = 'running'
      ORDER BY started_at DESC, rowid DESC LIMIT 1`, item.source_document_version_id);
    if (progress?.data) result.ocrProgress = JSON.parse(progress.data);
  }
  return { ...result, ...archivePermissions(db, ws, context, item) };
}

function visibleArchive(database, workspaceId, context, payload) {
  if (!context?.enabled) return payload;
  const items = (payload.items || []).filter((item) =>
    resolveObjectAccess(database, workspaceId, context, 'directive', item.id).allowed
  );
  return {
    ...payload,
    items,
    total: items.length,
    stats: {
      withMaterials: items.filter((item) => item.material_count > 0).length,
      withoutMaterials: items.filter((item) => item.material_count === 0).length,
      dated: items.filter((item) => item.issued_at).length
    },
    facets: {
      kinds: [...new Set(items.map((item) => item.directive_kind).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ru')),
      directions: [...new Set(items.map((item) => item.direction).filter(Boolean))].sort(),
      years: [...new Set(items.map((item) => String(item.issued_at || '').slice(0, 4)).filter((value) => /^\d{4}$/u.test(value)))].sort().reverse()
    }
  };
}

async function acceptFile(request, config, requestedType, fallbackTitle = '') {
  const encodedName = requireHeader(request, 'x-file-name', 'Передайте имя файла в заголовке X-File-Name.');
  const originalName = basename(decodeHeaderValue(encodedName));
  const mediaType = String(request.headers['content-type'] || 'application/octet-stream').split(';', 1)[0];
  const idempotencyKey = typeof request.headers['idempotency-key'] === 'string'
    ? request.headers['idempotency-key'].trim()
    : null;
  const blob = await storeIncomingStream(request, {
    blobDir: config.blobDir,
    tempDir: config.tempDir,
    maxBytes: config.maxUploadBytes,
    mediaType
  });
  return { originalName, mediaType, idempotencyKey, blob, title: fallbackTitle || originalName.replace(/\.[^.]+$/, '') || originalName, requestedType };
}

function saveIntake(database, workspaceId, context, intake, fields) {
  // Hold the write lock across lookup, registration, job creation and ACL.
  // The worker must never see the queued version without the operator's card.
  return database.transaction(() => {
    const existing = directiveByHash(database, workspaceId, intake.blob.sha256);
    if (intake.idempotencyKey) {
      const prior = database.get('SELECT id FROM document_versions WHERE upload_key = ?', intake.idempotencyKey);
      if (prior && prior.id !== existing?.version_id) {
        throw new AppError('idempotency_key_conflict', 'Ключ загрузки уже использован. Повторите загрузку с новым ключом.', 409);
      }
    }
    if (existing) {
      assertDirectiveAccess(database, workspaceId, context, existing.id);
      if (context?.enabled) assertObjectAccess(database, workspaceId, context, 'document', existing.document_id);
      if (existing.lifecycle_status !== 'active') {
        throw new AppError('source_inactive', 'Файл уже загружен. Восстановите его в разделе «Документы».', 409);
      }
      if (!context?.enabled || resolveObjectAccess(database, workspaceId, context, 'directive', existing.id, 'edit').allowed) {
        materializeDirectivePoints(database, workspaceId, existing.id);
      }
      return {
        duplicate: true,
        item: getDirectiveArchiveEntry(database, workspaceId, existing.id),
        document: {
          documentId: existing.document_id, versionId: existing.version_id, sha256: intake.blob.sha256,
          status: existing.processing_status, duplicateRequest: true
        }
      };
    }

    const document = registerDocument(database, {
      workspaceId, ...intake, detectedFormat: detectFormat(intake.originalName, intake.mediaType)
    });
    const item = createDirectiveArchiveEntry(database, {
      workspaceId, documentVersionId: document.versionId, ...fields
    });
    if (context?.enabled) {
      for (const [objectKind, objectId] of [['document', document.documentId], ['directive', item.id]]) {
        ensureObjectPolicy(database, {
          workspaceId, objectKind, objectId, ownerPersonId: context.personId || null, accessScope: 'restricted'
        });
      }
    }
    return { item, document, duplicate: false };
  });
}

export function createDirectiveArchiveRouter({ database, config, logger }) {
  return async function routeDirectiveArchive(request, response, url, requestId) {
    const method = request.method || 'GET';
    const path = url.pathname;
    if (!path.startsWith('/api/directive-archive')) return false;

    const workspace = workspaceOf(database, request);
    const context = request.auth;
    const segments = path.split("/");
    if (segments[2] === "directive-archive" && segments[4] === "circulation") {
      return routeCirculation(database, workspace.id, config, request, response, segments[3], segments.slice(5));
    }

    if (method === 'GET' && path === '/api/directive-archive') {
      const payload = listDirectiveArchive(database, workspace.id, archiveFilters(url));
      const visible = visibleArchive(database, workspace.id, context, payload);
      visible.maxUploadBytes = config.maxUploadBytes;
      for (const item of visible.items) Object.assign(item, archivePermissions(database, workspace.id, context, item));
      markArchiveCopies(database, workspace.id, visible.items);
      markPendingSheets(database, workspace.id, context, config, visible.items);
      return sendJson(response, 200, visible);
    }

    if (method === 'POST' && path === '/api/directive-archive') {
      const number = header(request, 'x-directive-number');
      const issuedAt = header(request, 'x-directive-date');
      const title = header(request, 'x-directive-title');
      if (!number) throw new AppError('directive_number_required', 'Укажите номер распоряжения.', 400);
      if (!issuedAt) throw new AppError('directive_date_required', 'Укажите дату распоряжения.', 400);
      if (!title) throw new AppError('directive_title_required', 'Укажите название распоряжения.', 400);

      const directiveKind = header(request, 'x-directive-kind') || 'Распоряжение';
      const kind = directiveKindKey(directiveKind);
      const intake = await acceptFile(request, config, ['order', 'decree'].includes(kind) ? kind : 'directive', title);
      let result;
      try {
        result = saveIntake(database, workspace.id, context, intake, {
          documentNumber: number, issuedAt, title, directiveKind,
          direction: header(request, 'x-directive-direction') || 'organizational',
          summary: header(request, 'x-directive-summary') || null,
          issuerRaw: header(request, 'x-directive-issuer') || null
        });
      } catch (error) {
        throw mappedError(error);
      }
      logger.info('directive archive entry accepted', {
        requestId, workspaceId: workspace.id, directiveId: result.item.id, duplicate: result.duplicate,
        documentId: result.document.documentId, versionId: result.document.versionId
      });
      return sendJson(response, result.duplicate ? 200 : 201, {
        ...result, item: presentEntry(database, workspace.id, context, result.item)
      });
    }

    const pointMatch = path.match(/^\/api\/directive-archive\/([^/]+)\/points\/([^/]+)(\/suggest)?$/u);
    if (pointMatch && ['POST', 'PATCH'].includes(method)) {
      const [, rawDirective, rawPoint, suggest] = pointMatch;
      const directiveId = decodeURIComponent(rawDirective);
      const pointId = decodeURIComponent(rawPoint);
      assertDirectiveAccess(database, workspace.id, context, directiveId, 'edit');
      if (method === 'POST' && pointId === 'materialize' && !suggest) {
        const directive = getDirectiveArchiveEntry(database, workspace.id, directiveId);
        if (!directive) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
        if (context?.enabled) assertObjectAccess(database, workspace.id, context, 'document', directive.source_document_id);
        const created = materializeDirectivePoints(database, workspace.id, directiveId);
        return sendJson(response, 200, { created });
      }
      if (method === 'PATCH' && !suggest) {
        const point = updatePoint(database, workspace.id, context, directiveId, pointId, await readJson(request));
        return sendJson(response, 200, { point });
      }
      if (method === 'POST' && suggest) {
        const controller = new AbortController();
        const stop = () => controller.abort();
        response.once('close', stop);
        try {
          const result = await pointSuggestion(database, workspace.id, context, directiveId, pointId, config, controller.signal);
          if (!response.destroyed) sendJson(response, 200, result);
          return true;
        } catch (error) {
          if (controller.signal.aborted) return true;
          throw error;
        } finally {
          response.off('close', stop);
        }
      }
      return false;
    }

    const materialContentMatch = path.match(/^\/api\/directive-archive\/([^/]+)\/materials\/([^/]+)\/content$/u);
    if (['GET', 'HEAD'].includes(method) && materialContentMatch) {
      const directiveId = decodeURIComponent(materialContentMatch[1]);
      const materialId = decodeURIComponent(materialContentMatch[2]);
      assertDirectiveAccess(database, workspace.id, context, directiveId, 'read');
      const file = getDirectiveMaterialFile(database, workspace.id, directiveId, materialId);
      if (!file) throw new AppError('directive_material_not_found', 'Отчётный материал не найден.', 404);
      return sendFile(request, response, file.path, {
        mediaType: file.media_type,
        fileName: file.file_name,
        sizeBytes: file.size_bytes,
        etag: file.sha256,
        disposition: file.media_type === 'application/pdf' || String(file.media_type || '').startsWith('image/')
          ? 'inline' : 'attachment'
      });
    }

    const materialMatch = path.match(/^\/api\/directive-archive\/([^/]+)\/materials\/([^/]+)$/u);
    if (method === 'DELETE' && materialMatch) {
      const directiveId = decodeURIComponent(materialMatch[1]);
      const materialId = decodeURIComponent(materialMatch[2]);
      assertDirectiveAccess(database, workspace.id, context, directiveId, 'edit');
      const item = detachDirectiveMaterial(database, workspace.id, directiveId, materialId);
      if (!item) throw new AppError('directive_material_not_found', 'Отчётный материал не найден.', 404);
      return sendJson(response, 200, { item: presentEntry(database, workspace.id, context, item) });
    }

    const materialsMatch = path.match(/^\/api\/directive-archive\/([^/]+)\/materials$/u);
    if (method === 'POST' && materialsMatch) {
      const directiveId = decodeURIComponent(materialsMatch[1]);
      assertDirectiveAccess(database, workspace.id, context, directiveId, 'edit');
      const intake = await acceptFile(request, config, 'directive_report_material', header(request, 'x-material-title'));
      assertDirectiveAccess(database, workspace.id, context, directiveId, 'edit');
      const document = registerDocument(database, {
        workspaceId: workspace.id,
        title: intake.title,
        originalName: intake.originalName,
        mediaType: intake.mediaType,
        detectedFormat: detectFormat(intake.originalName, intake.mediaType),
        blob: intake.blob,
        requestedType: intake.requestedType,
        idempotencyKey: intake.idempotencyKey
      });
      if (context?.enabled) {
        ensureObjectPolicy(database, {
          workspaceId: workspace.id,
          objectKind: 'document',
          objectId: document.documentId,
          ownerPersonId: context.personId || null,
          accessScope: 'restricted'
        });
      }
      let item;
      try {
        item = attachDirectiveMaterial(database, workspace.id, directiveId, {
          documentId: document.documentId,
          assignmentId: header(request, 'x-assignment-id') || null,
          kind: header(request, 'x-material-kind') || 'report',
          title: header(request, 'x-material-title') || intake.title,
          materialDate: header(request, 'x-material-date') || null,
          note: header(request, 'x-material-note') || null
        });
      } catch (error) {
        throw mappedError(error);
      }
      if (!item) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
      logger.info('directive report material attached', {
        requestId, workspaceId: workspace.id, directiveId, documentId: document.documentId
      });
      return sendJson(response, document.duplicateRequest ? 200 : 201, { item: presentEntry(database, workspace.id, context, item), document });
    }

    const directiveMatch = path.match(/^\/api\/directive-archive\/([^/]+)$/u);
    if (directiveMatch) {
      const directiveId = decodeURIComponent(directiveMatch[1]);
      if (method === 'GET') {
        assertDirectiveAccess(database, workspace.id, context, directiveId, 'read');
        const item = getDirectiveArchiveEntry(database, workspace.id, directiveId);
        if (!item) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
        return sendJson(response, 200, { item: presentEntry(database, workspace.id, context, item) });
      }
      if (method === 'PATCH') {
        let item;
        const changes = await readJson(request);
        assertDirectiveAccess(database, workspace.id, context, directiveId, 'edit');
        if (!canManageDirective(database, workspace.id, context, directiveId)) {
          throw new AppError('directive_access_forbidden', 'Нет права редактировать всё распоряжение.', 403);
        }
        if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.hasOwn(changes, 'status')) {
          throw new AppError('directive_status', 'Используйте действие в карточке распоряжения.', 400);
        }
        try { item = updateDirectiveArchiveEntry(database, workspace.id, directiveId, changes); }
        catch (error) { throw mappedError(error); }
        if (!item) throw new AppError('directive_not_found', 'Распоряжение не найдено.', 404);
        return sendJson(response, 200, { item: presentEntry(database, workspace.id, context, item) });
      }
    }

    return false;
  };
}

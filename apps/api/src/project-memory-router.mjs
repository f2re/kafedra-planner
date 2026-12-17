import { AppError } from '../../../packages/core/src/errors.mjs';
import { requireAuthenticated, requireRole } from '../../../packages/auth/src/policy.mjs';
import {
  createProjectMemoryEntry,
  deleteProjectMemoryEntry,
  getProjectMemory,
  resetAutoEntry,
  selectMemoryForTask,
  syncProjectMemory,
  syncProjectMemoryIfStale,
  updateProjectMemoryEntry,
  updateProjectMemoryProfile
} from '../../../packages/ai/src/project-memory.mjs';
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
  if (!workspace) {
    throw new AppError('workspace_not_initialized', 'Рабочее пространство не создано.', 500);
  }
  return workspace;
}

function assertReadAccess(context) {
  if (context?.enabled) {
    requireAuthenticated(context);
  }
}

function assertAdminAccess(context) {
  if (context?.enabled) {
    requireRole(context, 'admin');
  }
}

function canEditMemory(context) {
  return !context?.enabled || context.role === 'admin';
}

export function createProjectMemoryRouter({ database, config = {}, logger = null }) {
  return async function projectMemoryRouter(request, response, url) {
    const path = url.pathname;
    if (!path.startsWith('/api/project-memory')) return false;

    const method = request.method || 'GET';
    const context = request.auth || { enabled: Boolean(config.authEnabled) };
    const workspace = workspaceOf(database, request);
    const actorPersonId = context.personId || null;
    const actorLabel = context.user?.username || null;

    if (path === '/api/project-memory' && method === 'GET') {
      assertReadAccess(context);
      syncProjectMemoryIfStale(database, workspace.id);
      const memory = getProjectMemory(database, workspace.id);
      sendJson(response, 200, {
        ...memory,
        canEdit: canEditMemory(context)
      });
      return true;
    }

    if (path === '/api/project-memory/profile' && method === 'PUT') {
      assertAdminAccess(context);
      const body = await readJson(request, 256 * 1024);
      const memory = updateProjectMemoryProfile(database, workspace.id, body, { actorPersonId, actorLabel });
      logger?.info?.('project memory profile updated', { workspaceId: workspace.id, revision: memory.memoryRevision });
      sendJson(response, 200, {
        ok: true,
        ...memory,
        canEdit: true
      });
      return true;
    }

    if (path === '/api/project-memory/entries' && method === 'POST') {
      assertAdminAccess(context);
      const body = await readJson(request, 256 * 1024);
      const result = createProjectMemoryEntry(database, workspace.id, body, { actorPersonId, actorLabel });
      sendJson(response, 201, {
        ok: true,
        ...result
      });
      return true;
    }

    const resetMatch = path.match(/^\/api\/project-memory\/entries\/([^/]+)\/reset$/u);
    if (resetMatch && method === 'POST') {
      assertAdminAccess(context);
      const body = await readJson(request, 64 * 1024);
      const entryId = decodeURIComponent(resetMatch[1]);
      const result = resetAutoEntry(database, workspace.id, entryId, {
        actorPersonId,
        actorLabel,
        revision: body?.revision
      });
      sendJson(response, 200, { ok: true, ...result });
      return true;
    }

    const entryMatch = path.match(/^\/api\/project-memory\/entries\/([^/]+)$/u);
    if (entryMatch && method === 'PATCH') {
      assertAdminAccess(context);
      const body = await readJson(request, 256 * 1024);
      const entryId = decodeURIComponent(entryMatch[1]);
      const result = body?.action === 'reset'
        ? resetAutoEntry(database, workspace.id, entryId, {
            actorPersonId,
            actorLabel,
            revision: body?.revision
          })
        : updateProjectMemoryEntry(database, workspace.id, entryId, body, { actorPersonId, actorLabel });
      sendJson(response, 200, { ok: true, ...result });
      return true;
    }

    if (entryMatch && method === 'DELETE') {
      assertAdminAccess(context);
      const body = await readJson(request, 64 * 1024);
      const entryId = decodeURIComponent(entryMatch[1]);
      const revisionParam = url.searchParams.get('revision');
      const revision = body?.revision !== undefined
        ? body.revision
        : (revisionParam !== null ? Number(revisionParam) : undefined);
      const result = deleteProjectMemoryEntry(database, workspace.id, entryId, {
        actorPersonId,
        actorLabel,
        revision
      });
      sendJson(response, 200, { ok: true, ...result });
      return true;
    }

    if (path === '/api/project-memory/sync' && method === 'POST') {
      assertAdminAccess(context);
      const memory = syncProjectMemory(database, workspace.id, {
        force: true,
        actorPersonId,
        reason: 'manual'
      });
      logger?.info?.('project memory synced manually', { workspaceId: workspace.id, revision: memory.memoryRevision });
      sendJson(response, 200, {
        ok: true,
        ...memory,
        canEdit: true
      });
      return true;
    }

    if (path === '/api/project-memory/preview-context' && method === 'POST') {
      assertReadAccess(context);
      const body = await readJson(request, 64 * 1024);
      const selection = selectMemoryForTask(database, workspace.id, {
        taskId: String(body?.taskId || 'chat').trim() || 'chat',
        query: String(body?.query || ''),
        text: String(body?.text || ''),
        direction: String(body?.direction || ''),
        maxChars: body?.maxChars ? Number(body.maxChars) : 1800
      });
      sendJson(response, 200, {
        memoryHash: selection.memoryHash,
        memoryRevision: selection.memoryRevision,
        promptText: selection.promptText,
        selectedEntries: selection.selectedEntries,
        summary: selection.summary
      });
      return true;
    }

    return false;
  };
}

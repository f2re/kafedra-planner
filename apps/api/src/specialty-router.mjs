import { requireRole } from '../../../packages/auth/src/policy.mjs';
import { AppError } from '../../../packages/core/src/errors.mjs';
import {
  approveSpecialtyProposals,
  listSpecialtyProposals
} from '../../../packages/work-management/src/specialty-proposals.mjs';
import { readJson, sendJson } from './http-utils.mjs';

export function createSpecialtyRouter({ database, config }) {
  return async function routeSpecialty(request, response, url) {
    const list = request.method === 'GET' && url.pathname === '/api/specialty-proposals';
    const approve = request.method === 'POST' && url.pathname === '/api/specialty-proposals/approve';
    if (!list && !approve) return false;
    const auth = requireRole(request.auth, ['admin', 'manager']);
    const requested = request.headers['x-workspace-id'];
    const ws = auth.enabled ? auth.workspaceId : (requested
      ? database.get('SELECT id FROM workspaces WHERE id = ? OR code = ?', requested, requested)
      : database.get('SELECT id FROM workspaces ORDER BY created_at LIMIT 1'))?.id;
    if (!ws) throw new AppError('workspace_not_found', 'Рабочее пространство не найдено.', 404);
    const items = list ? listSpecialtyProposals(database, ws, auth, config)
      : approveSpecialtyProposals(database, ws, auth, config, (await readJson(request))?.items);
    return sendJson(response, 200, { items });
  };
}

import { AppError } from '../../../packages/core/src/errors.mjs';
import { personalBoard } from '../../../packages/work-management/src/personal-board.mjs';
import {
  createPersonalWork, editPersonalEvent, editPersonalTask, transitionPersonalWork
} from '../../../packages/work-management/src/personal-work.mjs';
import { readJson, sendJson } from './http-utils.mjs';

async function input(request) {
  const body = await readJson(request, 16 * 1024);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('personal_work_invalid', 'Проверьте данные записи.', 400);
  }
  return body;
}

export function createPersonalWorkRouter({ database, config }) {
  return async function routePersonalWork(request, response, { pathname, searchParams }) {
    const { auth, method } = request;
    if (pathname === '/api/personal-work' && method === 'GET') {
      const month = searchParams.get('month') ?? new Date().toISOString().slice(0, 7);
      sendJson(response, 200, database.transaction(() => personalBoard(database, auth, month, config), 'DEFERRED'));
    } else if (pathname === '/api/personal-work' && method === 'POST') {
      const result = createPersonalWork(database, auth, await input(request));
      sendJson(response, result.repeated ? 200 : 201, result);
    } else if (pathname === '/api/personal-work/transition' && method === 'POST') {
      sendJson(response, 200, transitionPersonalWork(database, auth, await input(request)));
    } else if (method === 'PATCH' && /^\/api\/personal-work\/tasks\/[^/]+$/u.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').at(-1));
      sendJson(response, 200, editPersonalTask(database, auth, id, await input(request)));
    } else if (method === 'PATCH' && /^\/api\/calendar\/[^/]+$/u.test(pathname) && auth.workspaceId) {
      const id = decodeURIComponent(pathname.split('/').at(-1));
      const event = database.get(`SELECT id FROM calendar_items WHERE workspace_id = ?
        AND id = ? AND source_kind = 'personal_event'`, auth.workspaceId, id);
      if (!event) return false;
      sendJson(response, 200, editPersonalEvent(database, auth, id, await input(request)));
    } else return false;
    return true;
  };
}

import { AppError } from '../../../packages/core/src/errors.mjs';
import { checkPluginForSave, draftPlugin, runPlugin } from '../../../packages/ai/src/assistant-plugins.mjs';
import { changePlugin, pluginLibrary } from '../../../packages/ai/src/plugin-library.mjs';
import { selectMemoryForTask } from '../../../packages/ai/src/project-memory.mjs';
import { readJson, sendJson } from './http-utils.mjs';

const path = '/api/assistant/plugins';

export function createAssistantPluginsRouter({ database, config, engine, fetchImpl, workspaceOf }) {
  return async (request, response, url) => {
    const { pathname } = url;
    if (pathname === path && ['GET', 'POST', 'DELETE'].includes(request.method)) {
      const accountId = request.auth?.accountId;
      if ((config.authEnabled || request.auth?.enabled) && !accountId) {
        throw new AppError('authentication_required', 'Требуется вход в систему.', 401);
      }
      const library = pluginLibrary(database, {
        workspaceId: workspaceOf(database, request).id, accountId, dataDir: config.dataDir
      });
      const body = request.method === 'GET' ? null : await readJson(request, 64 * 1024);
      if (request.method === 'POST') await checkPluginForSave(body);
      const plugins = request.method === 'GET' ? library.read()
        : changePlugin(database, library, body, request.method === 'DELETE');
      sendJson(response, 200, { plugins });
      return true;
    }

    const draft = pathname === `${path}/draft`;
    if (request.method !== 'POST' || (!draft && pathname !== `${path}/run`)) return false;
    const body = await readJson(request, 64 * 1024);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    try {
      const workspace = workspaceOf(database, request);
      const projectMemory = selectMemoryForTask(database, workspace.id, {
        taskId: draft ? 'plugin-draft-v1' : 'plugin-run',
        query: String(body?.request || ''),
        text: String(body?.text || '').slice(0, 600)
      });
      const options = { config: engine.config || config, fetchImpl, signal: controller.signal, projectMemory };
      const output = draft ? { draft: await draftPlugin(body, options) } : { reply: await runPlugin(body, options) };
      if (!response.destroyed) sendJson(response, 200, output);
    } catch (error) {
      if (!(error instanceof AppError) || !error.code.startsWith('local_llm_')) throw error;
      if (!response.destroyed) sendJson(response, error.status, { error: { code: error.code, message: error.message } });
    } finally {
      response.off('close', cancel);
    }
    return true;
  };
}

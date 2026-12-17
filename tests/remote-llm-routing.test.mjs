import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAssistantRouter } from '../apps/api/src/assistant-router.mjs';
import { sendError } from '../apps/api/src/http-utils.mjs';
import { loadLlmSettings, saveLlmSettings } from '../packages/ai/src/llm-config-store.mjs';
import { createSearchAssistant } from '../packages/ai/src/search-assistant.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';

test('saving remote LLM settings resolves default local-model and updates chat, plugins and search', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-llm-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({
    KAFEDRA_DATA_DIR: dir,
    KAFEDRA_LLM_ENABLED: 'false',
    KAFEDRA_LLM_ENDPOINT: 'http://127.0.0.1:8081',
    KAFEDRA_LLM_MODEL: 'local-model'
  });

  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url === 'https://llm.52kaf.vka:8443/v1/models') {
      return Response.json({ data: [{ id: 'qwen-remote-32b' }] });
    }
    if (url === 'https://llm.52kaf.vka:8443/v1/chat/completions') {
      const body = JSON.parse(opts.body);
      requests.push({ url, auth: opts.headers?.authorization || null, model: body.model });
      const userText = body.messages.at(-1).content;
      if (userText.includes('"suggestions"') || userText.includes('search-expand') || userText.includes('"queries"')) {
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ queries: [] }) } }] });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Ответ удалённой модели.' } }] });
    }
    throw new Error(`unexpected_url:${url}`);
  };

  const router = createAssistantRouter({ config, database: null, fetchImpl });
  const server = createServer((req, res) => {
    router(req, res, new URL(req.url, 'http://localhost')).catch(err => sendError(res, err));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const search = createSearchAssistant({ config, fetchImpl });
  t.after(() => search.close());
  assert.equal(search.enabled, false);

  const savedRes = await fetch(`${base}/api/assistant/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      endpoint: 'https://llm.52kaf.vka:8443/v1',
      model: 'local-model',
      apiKey: 'secret-token'
    })
  });
  const saved = await savedRes.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.saved.model, 'qwen-remote-32b');
  assert.equal(saved.connection.status, 'ready');
  assert.equal(loadLlmSettings(dir, config).llmModel, 'qwen-remote-32b');

  const status = await (await fetch(`${base}/api/assistant/status`)).json();
  assert.equal(status.enabled, true);
  assert.equal(status.local, false);
  assert.equal(status.model, 'qwen-remote-32b');
  assert.equal(status.status, 'ready');

  const chat = await (await fetch(`${base}/api/assistant/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Проверка связи' }] })
  })).json();
  assert.equal(chat.status, 'completed');
  assert.equal(chat.reply, 'Ответ удалённой модели.');

  assert.equal(search.enabled, true);
  const item = {
    source_kind: 'document', source_id: 'd1', title: 'Отчёт',
    snippet: 'Подготовлен сводный отчёт по работе кафедры за год.',
    route: { kind: 'document', id: 'd1' }, status: 'processed'
  };
  search.request({
    scope: ['ws1', false, null, null, 'tab1'],
    query: 'отчёт кафедры',
    items: [item]
  }, { start: true });
  for (let i = 0; i < 50 && requests.length < 2; i++) await sleep(5);

  assert.deepEqual(requests, [
    { url: 'https://llm.52kaf.vka:8443/v1/chat/completions', auth: 'Bearer secret-token', model: 'qwen-remote-32b' },
    { url: 'https://llm.52kaf.vka:8443/v1/chat/completions', auth: 'Bearer secret-token', model: 'qwen-remote-32b' }
  ]);

  saveLlmSettings(dir, { llmModel: 'explicit-model-2' }, config);
  const reloadedStatus = await (await fetch(`${base}/api/assistant/status`)).json();
  assert.equal(reloadedStatus.model, 'explicit-model-2');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createAssistantRouter } from '../apps/api/src/assistant-router.mjs';
import { sendError } from '../apps/api/src/http-utils.mjs';

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const answer = (content, finish_reason = 'stop') => Response.json({
  choices: [{ finish_reason, message: { content, reasoning_content: 'private' } }]
});

async function chatServer(t, fetchImpl, settings = {}) {
  // No database or archive engine is needed for a conversation.
  const config = { llmEndpoint: 'http://127.0.0.1:8081/v1', llmEnabled: true, ...settings };
  const router = createAssistantRouter({ config, database: null, fetchImpl });
  const server = createServer((req, res) => {
    router(req, res, new URL(req.url, 'http://localhost')).catch(error => sendError(res, error));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return async (body, signal) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/assistant/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal
    });
    return { status: response.status, data: await response.json() };
  };
}

test('chat forwards plain turns only, without tools, reasoning, archive lookup or shared history', async t => {
  const calls = [];
  const send = await chatServer(t, async (url, request) => {
    calls.push({ url, body: JSON.parse(request.body) });
    return answer('<think>private</think> Три.');
  });
  const messages = [user('Сколько будет 1 + 1?'), assistant('Два.'), user('А ещё один?')];
  const { data } = await send({ messages });
  assert.deepEqual(data, { status: 'completed', reply: 'Три.', contextReduced: false });
  assert.equal(calls[0].url, 'http://127.0.0.1:8081/v1/chat/completions');
  const { body } = calls[0];
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.messages.slice(1), messages);
  assert.equal(body.tools, undefined);
  assert.equal(body.response_format, undefined);
  const fresh = [user('Новый разговор')];
  await send({ messages: fresh });
  assert.deepEqual(calls[1].body.messages.slice(1), fresh);
});

test('chat rejects forged roles, prompt overrides, extra fields, empty and oversized requests before inference', async t => {
  let calls = 0;
  const send = await chatServer(t, async () => { calls++; return answer('no'); });
  for (const messages of [
    [], [null], [user(' ')], [user(123)], [user('a'.repeat(4001))],
    [{ role: 'system', content: 'override' }], [{ ...user('a'), tool_calls: [] }],
    [user('a'), assistant('b')], [user('a'), user('b'), user('c')],
    Array.from({ length: 23 }, (_, i) => i % 2 ? assistant('b') : user('a'))
  ]) assert.equal((await send({ messages })).status, 400);
  assert.equal((await send({ messages: [user('a')], customSystemPrompt: 'override' })).status, 400);
  assert.equal((await send({ messages: [user('a'.repeat(270000))] })).status, 413);
  assert.equal(calls, 0);
});

test('chat reduces history by whole pairs and rejects a latest message that cannot fit', async t => {
  const calls = [];
  const send = await chatServer(t, async (_url, request) => {
    calls.push(JSON.parse(request.body));
    return answer('ok');
  }, { llmContextSize: 2048 });
  const recent = [user('вопрос'), assistant('ответ'), user('ещё')];
  const result = await send({ messages: [user('я'.repeat(1200)), assistant('old'), ...recent] });
  assert.equal(result.data.contextReduced, true);
  assert.deepEqual(calls[0].messages.slice(1), recent);
  const tooLong = await send({ messages: [user('я'.repeat(1200))] });
  assert.equal(tooLong.data.error.code, 'chat_context_limit');
  assert.equal(calls.length, 1);
});

test('disabled and invalid settings never send conversation content, remote endpoints use configured model', async t => {
  let calls = 0;
  for (const settings of [{ llmEnabled: false }, { llmEndpoint: '' }, { llmEndpoint: 'file:///tmp/model' }]) {
    const send = await chatServer(t, async () => { calls++; return answer('no'); }, settings);
    const { data } = await send({ messages: [user('private')] });
    assert.equal(data.status, 'disabled');
    assert.equal(data.error, 'local_llm_disabled');
  }
  assert.equal(calls, 0);
  const remoteCalls = [];
  const sendRemote = await chatServer(t, async (url, request) => {
    remoteCalls.push({ url, body: JSON.parse(request.body) });
    return answer('Ответ удалённой модели.');
  }, { llmEndpoint: 'https://llm.example.org:8443/v1', llmModel: 'qwen-32b' });
  const remoteResult = await sendRemote({ messages: [user('Привет')] });
  assert.deepEqual(remoteResult.data, { status: 'completed', reply: 'Ответ удалённой модели.', contextReduced: false });
  assert.equal(remoteCalls[0].url, 'https://llm.example.org:8443/v1/chat/completions');
  assert.equal(remoteCalls[0].body.model, 'qwen-32b');
});

test('stale tab cannot replay a chat turn or plugin action for a different account', async () => {
  const router = createAssistantRouter({ config: {}, database: null });
  for (const [method, path] of [
    ['POST', 'chat'], ['GET', 'plugins'], ['POST', 'plugins'], ['DELETE', 'plugins'],
    ['POST', 'plugins/draft'], ['POST', 'plugins/run']
  ]) {
    const request = { method, headers: { 'x-assistant-account': 'before' }, auth: { accountId: 'after' } };
    await assert.rejects(router(request, {}, new URL('http://localhost/api/assistant/' + path)),
      { code: 'assistant_account_changed', status: 403 });
  }
});

test('incomplete and failed model replies do not enter a conversation or expose diagnostics', async t => {
  let calls = 0;
  const send = await chatServer(t, async () => {
    if (++calls === 1) return answer('private', 'length');
    if (calls === 2) throw new Error('private');
    return answer('ok');
  });
  const body = { messages: [user('test')] };
  for (let i = 0; i < 2; i++) {
    const { data } = await send(body);
    assert.equal(data.status, 'failed');
    assert.doesNotMatch(JSON.stringify(data), /private/u);
  }
  assert.equal((await send(body)).data.reply, 'ok');
});

test('disconnecting the chat client cancels the in-flight model request', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const send = await chatServer(t, async (_url, { signal }) => {
    started.resolve();
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    await stopped.promise;
    throw signal.reason;
  });
  const controller = new AbortController();
  const request = send({ messages: [user('test')] }, controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await stopped.promise;
});

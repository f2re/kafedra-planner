import { AppError } from '../../core/src/errors.mjs';
import { readResponse } from './llama-client.mjs';

export function isValidLlmEndpoint(endpoint) {
  try {
    const url = new URL(String(endpoint || '').trim());
    return ['http:', 'https:'].includes(url.protocol)
      && Boolean(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function isLocalEndpoint(endpoint) {
  try {
    const url = new URL(String(endpoint || '').trim());
    return isValidLlmEndpoint(endpoint)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

function completionBody({ config, messages, json, maxTokens = 2048 }) {
  return {
    model: config.llmModel || 'local-model', messages, stream: false,
    temperature: json ? 0.1 : 0.5,
    max_tokens: Math.min(config.llmMaxTokens || 4096, maxTokens),
    chat_template_kwargs: { enable_thinking: false },
    ...(json ? { response_format: { type: 'json_object' } } : {})
  };
}

function visibleAnswer(choice) {
  const message = choice?.message;
  if (!['stop', undefined, null].includes(choice?.finish_reason)
    || message?.tool_calls?.length || message?.function_call || message?.refusal
    || typeof message?.content !== 'string') return '';
  // Some llama.cpp templates include the end marker only.
  const parts = message.content.split(/<\/think>/iu);
  return parts.at(-1).split(/<think>/iu)[0].trim();
}

export async function localCompletion({ config = {}, messages, signal, fetchImpl = fetch, json = false, maxTokens }) {
  if (!config.llmEnabled || !config.llmEndpoint) {
    throw new AppError('local_llm_disabled', 'Включите модель ИИ в настройках ассистента.', 409);
  }
  if (!isValidLlmEndpoint(config.llmEndpoint)) {
    throw new AppError('local_llm_disabled', 'Проверьте адрес сервера ИИ в настройках ассистента.', 409);
  }
  const endpoint = new URL(config.llmEndpoint).href.replace(/\/+$/u, '').replace(/\/v1$/u, '');
  const timeout = AbortSignal.timeout(config.llmTimeoutMs || 45_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { 'content-type': 'application/json' };
  if (config.llmApiKey) headers.authorization = `Bearer ${config.llmApiKey}`;
  const body = completionBody({ config, messages, json, maxTokens });
  const send = () => {
    requestSignal.throwIfAborted();
    return fetchImpl(`${endpoint}/v1/chat/completions`, {
      method: 'POST', headers, redirect: 'error', signal: requestSignal, body: JSON.stringify(body)
    });
  };
  try {
    let response = await send();
    if (json && [400, 422].includes(response.status)) {
      await response.body?.cancel();
      delete body.response_format;
      response = await send();
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new Error('llm_invalid_response');
      }
      throw new Error('llm_unavailable');
    }
    const data = await readResponse(response);
    requestSignal.throwIfAborted();
    const content = visibleAnswer(data?.choices?.[0]);
    if (content) return content;
    throw new Error('llm_invalid_response');
  } catch (error) {
    if (signal?.aborted) throw new AppError('local_llm_cancelled', 'Запрос отменён.', 409);
    if (timeout.aborted) throw new AppError('local_llm_timeout', 'Модель не успела ответить. Повторите запрос.', 504);
    // A malformed or truncated completion is specific to this chunk. Retrying
    // the entire document on the same chunk would starve the remaining text.
    if (json && ['llm_invalid_response', 'llm_response_too_large'].includes(error?.message)) {
      throw new AppError('local_llm_invalid_response', 'Модель вернула неполный ответ. Попробуйте сократить запрос.', 422);
    }
  }
  throw new AppError('local_llm_failed', 'Не удалось получить полный ответ. Проверьте модель ИИ и повторите запрос.', 502);
}

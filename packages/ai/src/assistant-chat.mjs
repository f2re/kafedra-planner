import { AppError } from '../../core/src/errors.mjs';
import { localCompletion } from './local-completion.mjs';
import { injectProjectMemory } from './project-memory.mjs';

const SYSTEM = 'Ты — собеседник. Отвечай на языке пользователя. У тебя нет доступа к документам кафедры, инструментам и сети. Если не знаешь ответа, так и скажи.';

function readMessages(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages) || Object.keys(body).length !== 1 ||
      messages.length > 21 || messages.length % 2 !== 1) {
    throw new AppError('chat_invalid_request', 'Передайте сообщение и не более десяти предыдущих пар реплик.');
  }
  return messages.map((entry, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    if (entry?.role !== role || Object.keys(entry).length !== 2 ||
        typeof entry.content !== 'string' || !entry.content.trim()) {
      throw new AppError('chat_invalid_message', 'Ожидаются непустые сообщения пользователя и ответы модели по очереди.');
    }
    if (role === 'user' && entry.content.length > 4000) {
      throw new AppError('chat_message_too_long', 'Сократите сообщение до 4000 символов.');
    }
    return { role, content: entry.content.trim() };
  });
}

// Chat has no archive lookup, tool calls, prompt overrides or shared response cache.
export async function chatWithAssistant({ body, config, signal, fetchImpl, projectMemory = config?.projectMemory || null }) {
  const messages = readMessages(body);
  const systemPrompt = injectProjectMemory(SYSTEM, projectMemory);
  const context = config.llmContextSize || 8192;
  const maxTokens = Math.min(1536, config.llmMaxTokens || 1536, Math.floor(context / 3));
  // Conservative UTF-8 budget, retaining whole turns and never cutting the latest message.
  const cost = message => Buffer.byteLength(message.content) + 16;
  let start = messages.length - 1;
  let remaining = context - maxTokens - 128 - Buffer.byteLength(systemPrompt) - cost(messages[start]);
  if (remaining < 0) {
    throw new AppError('chat_context_limit', 'Сообщение слишком длинное для этой модели. Сократите текст.');
  }
  while (start >= 2) {
    const pair = cost(messages[start - 2]) + cost(messages[start - 1]);
    if (pair > remaining) break;
    remaining -= pair;
    start -= 2;
  }
  try {
    const reply = await localCompletion({
      config, signal, fetchImpl, maxTokens,
      messages: [{ role: 'system', content: systemPrompt }, ...messages.slice(start)]
    });
    return { status: 'completed', reply, contextReduced: start > 0 };
  } catch (error) {
    if (!(error instanceof AppError) || !error.code.startsWith('local_llm_')) throw error;
    const disabled = ['local_llm_disabled', 'local_llm_remote'].includes(error.code);
    return { status: disabled ? 'disabled' : 'failed', error: error.code, message: error.message };
  }
}

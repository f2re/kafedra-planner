import { Worker } from 'node:worker_threads';
import { AppError } from '../../core/src/errors.mjs';

const errors = {
  syntax: 'Синтаксическая ошибка. Проверьте код или попросите модель исправить его.',
  runtime: 'Ошибка выполнения. Проверьте код и формат данных. Для расчёта доступно 8 МиБ памяти.',
  missing: 'Плагин не вернул результат. Верните текст, число или данные JSON через return.',
  output: 'Результат превышает 32 000 символов. Уменьшите объём данных.',
  limit: 'Плагин превысил лимит времени или памяти. Упростите расчёт.',
  cancelled: 'Выполнение остановлено.',
  busy: 'Сейчас выполняются другие плагины. Повторите чуть позже.',
  unavailable: 'Не удалось запустить интерпретатор плагинов. Проверьте установку.'
};
const failure = reason => new AppError('plugin_' + reason, errors[reason], reason === 'busy' ? 429 : 422);
let running = 0;

// Omitted text means compile only. A real invocation can have an empty input.
// Each worker owns a fresh WASM instance. Neither the model nor the guest
// controls the worker path, Node options or host capabilities.
export async function interpretPlugin(code, text, signal) {
  if (signal?.aborted) throw failure('cancelled');
  if (running >= 2) throw failure('busy');
  running++;
  let worker, deadline, cancel;
  try {
    worker = new Worker(new URL('./plugin-interpreter.mjs', import.meta.url), {
      workerData: { code, text }, env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 }
    });
    return await new Promise((resolve, reject) => {
      cancel = () => reject(failure('cancelled'));
      signal?.addEventListener('abort', cancel, { once: true });
      deadline = setTimeout(() => reject(failure('limit')), 1500);
      worker.once('error', () => reject(failure('unavailable')));
      worker.once('exit', () => reject(failure('unavailable')));
      worker.once('message', ({ error, reply }) => {
        if (error && Object.hasOwn(errors, error)) return reject(failure(error));
        if (typeof reply !== 'string' || reply.length > 32000) return reject(failure('output'));
        if (text !== undefined && !reply.trim()) return reject(failure('missing'));
        resolve(reply);
      });
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw failure('unavailable');
  } finally {
    clearTimeout(deadline);
    if (cancel) signal?.removeEventListener('abort', cancel);
    await worker?.terminate();
    running--;
  }
}

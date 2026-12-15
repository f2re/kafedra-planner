import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPlugin } from '../packages/ai/src/assistant-plugins.mjs';
import { AppError } from '../packages/core/src/errors.mjs';

const config = { llmEnabled: false };
const run = (code, text = '', signal) => runPlugin({ code, text }, { config, signal });

function rejectsPlugin(promise, ...reasons) {
  return assert.rejects(promise, error => {
    assert.ok(error instanceof AppError);
    assert.ok(reasons.some(reason => error.code === 'plugin_' + reason), error.code);
    assert.match(error.message, /[а-яё]{3}/iu);
    return true;
  });
}

test('JavaScript plugins run offline and receive the original text including whitespace', async () => {
  for (const text of ['', '   ', '  Кафедра\r\n\t"План" \\ 🌦️\n']) {
    assert.equal(await run('return "[" + text + "]";', text), `[${text}]`);
  }
  const result = await run(`
    const hours = text.split("\\n").map(Number);
    return { hours, total: hours.reduce((sum, value) => sum + value, 0), final: false };
  `, '12\n0\n8');
  assert.equal(typeof result, 'string');
  assert.deepEqual(JSON.parse(result), { hours: [12, 0, 8], total: 20, final: false });
});

test('plugins have no host APIs or shared state between runs', async () => {
  const types = await run(`return [typeof process, typeof require, typeof module, typeof Buffer,
    typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof document, typeof window];`);
  assert.deepEqual(JSON.parse(types), Array(9).fill('undefined'));
  const count = 'globalThis.counter = (globalThis.counter || 0) + 1; return String(globalThis.counter);';
  assert.equal(await run(count), '1');
  assert.equal(await run(count), '1');
});

test('invalid code, execution errors and missing results produce readable plugin errors', async () => {
  await rejectsPlugin(run('return (1 + );'), 'syntax');
  for (const code of ['return JSON.parse(text);', 'return Promise.resolve(42);', 'return 0 / 0;']) {
    await rejectsPlugin(run(code), 'runtime');
  }
  for (const code of ['const n = text.length;', 'return "";', 'return "   ";']) {
    await rejectsPlugin(run(code), 'missing');
  }
  assert.equal(await run('return text.length;'), '0');
});

test('plugin limits apply to source, input, returned strings and serialized results', async () => {
  const code = 'return "я".repeat(32000);';
  const boundary = '/*' + 'x'.repeat(8000 - code.length - 4) + '*/' + code;
  assert.equal(await run(boundary), 'я'.repeat(32000));
  await rejectsPlugin(run(boundary + ';'), 'invalid_field');
  assert.equal(await run('return text.length;', 'я'.repeat(12000)), '12000');
  await rejectsPlugin(run('return text.length;', 'я'.repeat(12001)), 'invalid_field');
  await rejectsPlugin(run('return "x".repeat(32001);'), 'output');
  await rejectsPlugin(run('return { value: "x".repeat(32000) };'), 'output');
});

test('cancelling active plugins releases both execution slots', async () => {
  await rejectsPlugin(run('return "ok";', '', AbortSignal.abort()), 'cancelled');
  const controller = new AbortController();
  const pending = [1, 2].map(() => rejectsPlugin(run('return "ok";', '', controller.signal), 'cancelled'));
  const overflow = rejectsPlugin(run('return "ok";'), 'busy');
  controller.abort();
  await Promise.all([...pending, overflow]);
  assert.deepEqual(await Promise.all(['A', 'B'].map(text => run('return text;', text))), ['A', 'B']);
});

test('unbounded computation and excess memory stop promptly and the next run works', async () => {
  const allocate = 'return new Uint8Array(Number(text) * 1024 * 1024).length;';
  assert.equal(await run(allocate, '6'), String(6 * 1024 * 1024));
  for (const [code, text, ...reasons] of [
    ['let n = 1; while (n > 0) n++; return String(n);', '', 'limit'],
    [allocate, '9', 'runtime', 'limit']
  ]) {
    const start = performance.now();
    await rejectsPlugin(run(code, text), ...reasons);
    assert.ok(performance.now() - start < 2000, 'Plugin exceeded the two-second execution budget');
    assert.equal(await run('return text;', 'Готово'), 'Готово');
  }
});

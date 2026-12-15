import { parentPort, workerData } from 'node:worker_threads';
import { loadQuickJS } from '../vendor/quickjs/engine.mjs';

// This fixed source runs inside QuickJS. Its Function constructor belongs to
// the guest. Source and input cross the boundary as data, never as host JS.
// Constructing the function alone checks syntax without running the body.
const runner = String.raw`(payload => {
  const { code, text } = JSON.parse(payload);
  const encode = JSON.stringify;
  let run;
  try {
    run = Function('text', '"use strict";\n' + code);
  } catch {
    return '{"error":"syntax"}';
  }
  if (text === undefined) return '{"reply":""}';
  const value = run(text);
  if (typeof value?.then === 'function' || (typeof value === 'number' && !Number.isFinite(value))) {
    return '{"error":"runtime"}';
  }
  const reply = typeof value === 'string' ? value : encode(value, null, 2);
  if (!reply) return '{"error":"missing"}';
  if (reply.length > 32000) return '{"error":"output"}';
  return encode({ reply });
})`;

const engine = await loadQuickJS();
const vm = engine.newContext();
const deadline = performance.now() + 350;
vm.runtime.setMemoryLimit(8 * 1024 * 1024);
vm.runtime.setMaxStackSize(256 * 1024);
vm.runtime.setInterruptHandler(() => performance.now() >= deadline);

function interpret() {
  using program = vm.unwrapResult(vm.evalCode(runner, 'run.js', { type: 'global' }));
  using input = vm.newString(JSON.stringify(workerData));
  using result = vm.callFunction(program, vm.undefined, input);
  if (performance.now() >= deadline) return { error: 'limit' };
  // Never inspect guest exceptions or objects from the host.
  if (result.error || vm.typeof(result.value) !== 'string') return { error: 'runtime' };
  const { reply, error } = JSON.parse(vm.getString(result.value));
  return error ? { error } : { reply };
}

try {
  parentPort.postMessage(interpret());
} catch {
  parentPort.postMessage({ error: 'limit' });
} finally {
  vm.dispose();
}

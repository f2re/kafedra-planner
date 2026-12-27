import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectOcrLine, suggestOcrCorrections } from '../packages/ai/src/ocr-corrections.mjs';

test('Один потерянный знак восстанавливается по форме слова с сохранением регистра и разделителей', () => {
  const text = '📎 Переч□нь  оборудован�я, реш□ние и реш□ние.';
  const { candidates, suggestion } = inspectOcrLine(text);
  assert.equal(suggestion, '📎 Перечень  оборудования, решение и решение.');
  assert.equal(candidates.length, 4);
  for (const item of candidates) assert.equal(text.slice(item.start, item.end), item.before);
  for (const raw of ['Выписк�', '�ешение', 'пр□ток□л', 'сочин□ние', 'кафедры', 'решение']) {
    assert.equal(inspectOcrLine(raw).suggestion, null, raw);
  }
});

test('В ручном и автоматическом режиме коды и фамилии остаются для сверки даже при низкой уверенности', () => {
  for (const manual of [false, true]) {
    for (const text of ['АCЦ', 'Лaб-020', '07/Лaб', 'Рощина Е. В., Рошина А. Л.', 'В. А. Лисовей',
      'Луговой-Верей Ю. Н.', 'Сад�вина И. Д.', 'Сад0вина И. Д.', 'Рябинова\tМария\t5\t\t4']) {
      const result = inspectOcrLine(text, { confidence: 51 }, manual);
      assert.equal(result.suspicious, true);
      assert.ok(result.marks.length > 0, text);
      assert.deepEqual(result.candidates, [], text);
      assert.equal(result.suggestion, null);
    }
  }
  assert.deepEqual(inspectOcrLine('Код АCЦ').marks, [[4, 7]]);
});

test('Модель не может заменить фамилию или изменить регистр, остальные подсказки остаются', async () => {
  const text = 'Рoславина\tЛидия\t5\t\t4';
  const rows = [text, 'Пдготовить переч□нь', 'сверить'].map((value, index) => ({
    line: index + 1, text: value, candidates: inspectOcrLine(value, {}, true).candidates
  }));
  const edits = [
    { ref: 1, before: 'Рoславина', after: 'Рославинаа' },
    { ref: 2, before: 'Пдготовить', after: 'Подготовить' },
    { ref: 3, before: 'переч□нь', after: 'перечни' },
    { ref: 4, before: 'сверить', after: 'Сверить' }
  ];
  const result = await suggestOcrCorrections({
    rows, config: { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8081' },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: JSON.stringify({ edits }) } }] })
  });
  assert.equal(result.modelStatus, 'partial');
  assert.deepEqual(result.suggestions, [
    { line: 1, text: 'Рославина\tЛидия\t5\t\t4', fromModel: false },
    { line: 2, text: 'Подготовить перечень', fromModel: true },
    { line: 3, text: null, fromModel: false }
  ]);
});

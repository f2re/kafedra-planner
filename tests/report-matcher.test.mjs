import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreReportCandidate } from '../packages/reports/src/matcher.mjs';

test('отчёт уверенно сопоставляется по номеру, исполнителю и смыслу', () => {
  const result = scoreReportCandidate({
    document: {
      title: 'Отчёт по распоряжению № 47-р',
      text: 'Иванов Иван Иванович подготовил отчёт по научно-исследовательской работе. Поручение выполнено.',
      date: '2026-08-18'
    },
    assignment: {
      title: 'Подготовить отчёт по НИР',
      instructionText: 'Подготовить отчёт по научно-исследовательской работе',
      expectedResult: 'Отчёт по НИР',
      documentNumber: '47-р',
      dueDate: '2026-08-20',
      direction: 'science',
      executors: [{ displayName: 'Иванов Иван Иванович' }]
    }
  });
  assert.ok(result.score >= 0.65, `score=${result.score}`);
  assert.ok(result.reasons.some((reason) => reason.code === 'directive_number'));
  assert.ok(result.reasons.some((reason) => reason.code === 'executor'));
});

test('посторонний документ не получает высокий балл', () => {
  const result = scoreReportCandidate({
    document: { title: 'Смета закупок', text: 'Поставка мебели и расходных материалов', date: '2026-05-01' },
    assignment: { title: 'Подготовить отчёт по НИР', instructionText: 'Научный отчёт', dueDate: '2026-08-20', executors: [] }
  });
  assert.ok(result.score < 0.28, `score=${result.score}`);
});

test('номер основания и фамилия совпадают целиком, число в дате не считается номером', () => {
  const reasons = (text, documentNumber) => scoreReportCandidate({
    document: { text }, assignment: { documentNumber, executors: [{ raw: 'Иванов' }] }
  }).reasons.map(reason => reason.code);
  for (const number of ['147-р', '47-рс', '47-р/2', '47-р.2', 'А-47-р']) {
    assert.deepEqual(reasons('Отчёт № ' + number + ' Иванова', '47-р'), ['report_language']);
  }
  assert.deepEqual(reasons('Накладная от 4.05.2026. Поставка 4 тракторов.', '4'), []);
  assert.ok(reasons('По распоряжению № 4.', '4').includes('directive_number'));
  assert.deepEqual(reasons('№ 47 – р. ИВАНОВ', '47-р'), ['directive_number', 'executor']);
});

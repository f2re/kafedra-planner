import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestDirectivePoint } from '../packages/ai/src/directive-point.mjs';

const people = [
  { id: 'p1', displayName: 'Иванов Алексей Иванович' },
  { id: 'p2', displayName: 'Петрова Вера Петровна' },
  { id: 'p3', displayName: 'Орлов Андрей Алексеевич' }
];
const point = { text: 'Представить отчёт о научной работе кафедры за 2027 год.', issuedAt: '2028-02-23', direction: 'science' };
const similar = { text: 'Представить отчет о научной работе кафедры за 2026 год.',
  issuedAt: '2027-01-01', dueDate: '2027-01-08', executorPersonId: 'p1', controllerPersonId: 'p2', relevance: 'ours' };
const config = { llmEnabled: true, llmEndpoint: 'http://127.0.0.1:8081/v1' };
const reply = (answer) => new Response(JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(answer) } }]
}));

test('Сходство пунктов важнее частоты, срок отсчитывается от нового документа без переноса старой даты', async () => {
  const other = { ...similar, text: 'Представить отчёт о пожарной безопасности.', executorPersonId: 'p3', relevance: 'not_ours' };
  const near = { ...other, text: 'Представить отчёт о научной работе аспирантов за 2027 год.' };
  const examples = [other, other, near, near, similar];
  const result = await suggestDirectivePoint({ point, people, examples });
  assert.equal(result.modelStatus, 'disabled');
  assert.equal(result.exampleCount, 3);
  assert.equal(result.relevance, 'ours');
  assert.equal(result.executorPersonId, 'p1');
  assert.equal(result.controllerPersonId, 'p2');
  assert.equal(result.dueDate, '2028-03-01');
  assert.equal(similar.dueDate, '2027-01-08');
});

test('Равносильные противоречащие решения и недоступные сотрудники не дают случайного назначения', async () => {
  const alternative = { ...similar, relevance: 'unimportant', executorPersonId: 'p3', dueDate: '2027-01-10' };
  const result = await suggestDirectivePoint({ point, people: [people[0], people[2]], examples: [similar, alternative] });
  assert.equal(result.exampleCount, 2);
  assert.equal(result.relevance, null);
  assert.equal(result.executorPersonId, null);
  assert.equal(result.controllerPersonId, null);
  assert.equal(result.dueDate, null);
  const absent = await suggestDirectivePoint({ point, people, examples: [{ ...similar, text: 'Утвердить расписание экзаменов.' }] });
  assert.equal(absent.exampleCount, 0);
  assert.equal(absent.relevance, null);
  assert.equal(absent.executorPersonId, null);
});

test('Отключение модели, некорректный адрес и недостаточный контекст не отправляют данные, а удалённая модель работает', async () => {
  let calls = 0;
  for (const settings of [{ ...config, llmEnabled: false }, { ...config, llmEndpoint: 'file:///tmp/model' },
    { ...config, llmContextSize: 600 }]) {
    const result = await suggestDirectivePoint({ point, people, examples: [similar], config: settings,
      fetchImpl: () => { calls++; } });
    assert.equal(result.modelStatus, settings.llmEnabled ? 'unavailable' : 'disabled');
    assert.equal(result.executorPersonId, 'p1');
  }
  assert.equal(calls, 0);
  let remoteUrl;
  let remoteModel;
  const remote = await suggestDirectivePoint({
    point, people, examples: [similar],
    config: { ...config, llmEndpoint: 'https://remote.example/api/v1', llmModel: 'qwen-remote' },
    fetchImpl: async (url, opts) => {
      remoteUrl = url;
      remoteModel = JSON.parse(opts.body).model;
      return reply({ relevance: 'ours', executor: 1, controller: null, days: 7 });
    }
  });
  assert.equal(remoteUrl, 'https://remote.example/api/v1/chat/completions');
  assert.equal(remoteModel, 'qwen-remote');
  assert.equal(remote.modelStatus, 'used');
});

test('Локальная модель видит текущий текст и структурные признаки решений, исходные записи остаются неизменными', async () => {
  const examples = [{ ...similar, text: similar.text + ' Конфиденциально.' }, { ...similar, executorPersonId: 'p3' }];
  let request;
  const savedPoint = Object.freeze({ ...point, dueDate: '2028-03-03', controllerPersonId: 'p3', relevance: 'ours' });
  const result = await suggestDirectivePoint({ point: savedPoint, people, examples, config,
    fetchImpl: async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      const data = JSON.parse(request.body.messages.at(-1).content);
      const ref = data.people.find((entry) => entry.name.startsWith('Иванов')).ref;
      return reply({ relevance: 'not_ours', executor: ref, controller: data.examples[0].controller, days: 7 });
    } });
  assert.equal(request.url, 'http://127.0.0.1:8081/v1/chat/completions');
  const sent = request.body.messages.at(-1).content;
  assert.doesNotMatch(sent, /Конфиденциально|2027-01-08|p1|p2|p3/u);
  assert.equal(JSON.parse(sent).text, point.text);
  assert.equal(JSON.parse(sent).examples[0].days, 7);
  assert.equal(result.modelStatus, 'used');
  assert.equal(result.relevance, 'ours');
  assert.equal(result.executorPersonId, 'p1');
  assert.equal(result.controllerPersonId, 'p3');
  assert.equal(result.dueDate, '2028-03-03');
});

test('Невалидные имена, роли, даты, посторонние поля и сетевой сбой изолированы от последующих пунктов', async () => {
  for (const answer of [{ executor: 'Иванов' }, { executor: 2 }, { executor: 3 }, { days: 333 }, { dueDate: '2050-01-01' },
    { relevance: 'completed' }, { status: 'completed' }, {}, null]) {
    const result = await suggestDirectivePoint({ point, people, examples: [similar], config, fetchImpl: async () => reply(answer) });
    assert.equal(result.modelStatus, 'invalid');
    assert.equal(result.executorPersonId, 'p1');
    assert.equal(result.dueDate, '2028-03-01');
  }
  const unavailable = await suggestDirectivePoint({ point, people, examples: [similar], config, fetchImpl: async () => {
    throw new Error('secret');
  } });
  assert.equal(unavailable.modelStatus, 'unavailable');
  assert.doesNotMatch(unavailable.reason, /secret/u);
  const next = await suggestDirectivePoint({ point: { text: 'Орлову подготовить учебный план.' }, people, config,
    fetchImpl: async () => reply({ relevance: 'ours', executor: 1 }) });
  assert.equal(next.modelStatus, 'used');
  assert.equal(next.executorPersonId, 'p3');
  assert.equal(next.relevance, 'ours');
  assert.equal(next.exampleCount, 0);
  const ambiguous = await suggestDirectivePoint({ point: { text: 'Орлову подготовить учебный план.' },
    people: [...people, { id: 'p4', displayName: 'Орлов Кирилл Николаевич' }], config,
    fetchImpl: async () => reply({ executor: 1 }) });
  assert.equal(ambiguous.executorPersonId, null);
  assert.equal(ambiguous.modelStatus, 'invalid');
});

test('Без даты основания или осмысленной длительности старый срок не подсказан', async () => {
  for (const date of ['2026-01-01', '2027-02-29', '2029-01-01', null]) {
    const result = await suggestDirectivePoint({ point, people, examples: [{ ...similar, dueDate: date }] });
    assert.equal(result.dueDate, null);
  }
  const noBase = await suggestDirectivePoint({ point: { ...point, issuedAt: null }, people, examples: [similar] });
  assert.equal(noBase.dueDate, null);
});

test('Отмена не интерпретируется как отказ модели', async () => {
  const controller = new AbortController();
  await assert.rejects(suggestDirectivePoint({ point, people, config, signal: controller.signal, fetchImpl: async () => {
    controller.abort();
    return reply({ relevance: 'ours' });
  } }), { name: 'AbortError' });
});

test('Срок из пункта важнее старых решений, рабочие дни и срок с момента получения требуют уточнения', async () => {
  const examples = [{ ...similar, text: similar.text + ' Ответственный: Иванов Алексей Иванович. Срок: 08.01.2027.' }];
  for (const [deadline, expected] of [
    ['в течение 3 календарных дней со дня подписания', '2028-02-26'],
    ['до 2028-03-15', '2028-03-15'],
    ['в течение 7 рабочих дней', null],
    ['в течение 4 дней с даты получения копии', null]
  ]) {
    const result = await suggestDirectivePoint({ point: { ...point, text: point.text + ' ' + deadline }, people, examples });
    assert.equal(result.dueDate, expected);
  }
  const negative = await suggestDirectivePoint({ point: { ...point, text: 'Не ' + point.text }, people, examples });
  assert.equal(negative.exampleCount, 0);
  assert.equal(negative.executorPersonId, null);
});

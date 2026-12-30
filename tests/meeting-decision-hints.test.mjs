import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionDeadline, directoryName } from '../public/meetings-decision-hints.js';

test('Срок решения требует явного указания, полной даты и отсутствия противоречий', () => {
  assert.deepEqual(decisionDeadline('Приказ от 01.02.2028 исполнить в срок до 29 февраля 2028 года.'), {
    value: '2028-02-29', quote: 'до 29 февраля 2028'
  });
  assert.equal(decisionDeadline('Срок исполнения — 3.4.2027. Повторно не позднее 03/04/2027.').value, '2027-04-03');
  for (const text of ['О приказе от 23.01.2027', 'До 10 декабря', 'До 29.02.2027', 'Срок: 00.03.2027',
    'До 01.09.2027 сдать проект, до 20.09.2027 выпустить отчёт.']) {
    assert.equal(decisionDeadline(text), null, text);
  }
});

test('ФИО из справочника предлагается только при единственном совпадении', () => {
  const name = 'Семёнова Анна Ивановна';
  const people = [{ display_name: name }, { display_name: 'Семёнова Анна Сергеевна' }];
  assert.equal(directoryName('А.И. Семенова', people), name);
  assert.equal(directoryName('Семёнова А. И.', people), name);
  assert.equal(directoryName('Семёнова', people), null);
  assert.equal(directoryName('Семёнова А.И., Ветров И.А.', people), null);
  people.push({ display_name: 'Семенова Александра Ивановна' });
  assert.equal(directoryName('Семёнова А.И.', people), null);
  assert.equal(directoryName(name, people), name);
});

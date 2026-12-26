import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import {
  listAgendaSources,
  addAgendaItem,
  updateAgendaItem,
  STANDARD_AGENDA_TOPICS
} from '../packages/protocols/src/meeting-agenda.mjs';

const migrationsDir = resolve('migrations');

test('meeting-agenda: поиск по существующим заседаниям и типовым вопросам кафедры', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-agenda-sources-test-'));
  const database = new Database(join(root, 'test.sqlite3'), { migrationsDir });
  const workspace = ensureDefaultWorkspace(database);
  const now = new Date().toISOString();

  // Create two meetings
  database.run(`
    INSERT INTO meetings(id, workspace_id, title, status, meeting_date, protocol_number, evidence_json, created_at, updated_at)
    VALUES('m-prev', ?, 'Заседание кафедры № 2', 'confirmed_auto', '2026-09-15', '2', '{}', ?, ?)
  `, workspace.id, now, now);

  database.run(`
    INSERT INTO meetings(id, workspace_id, title, status, meeting_date, protocol_number, evidence_json, created_at, updated_at)
    VALUES('m-new', ?, 'Заседание кафедры № 3', 'draft', '2026-10-20', '3', '{}', ?, ?)
  `, workspace.id, now, now);

  for (const code of ['ocr_failed', 'agenda_missing']) {
    database.run(`INSERT INTO review_items(id, workspace_id, source_kind, source_id, issue_code, title,
      explanation, proposed_action, severity, status, context_json, created_at)
      VALUES(?, ?, 'document_version', 'unread', ?, 'Проверить', 'Пояснение', 'action', 'warning', 'open', '{"meetingId":"m-new"}', ?)`,
      code, workspace.id, code, now);
  }

  // Add agenda item in previous meeting
  database.run(`
    INSERT INTO agenda_items(
      id, meeting_id, item_no, title, heard_text, discussed_text, decision_text,
      evidence_json, created_at, source_kind, source_id, source_label, updated_at
    ) VALUES(
      'ai-prev-1', 'm-prev', 1, 'Об утверждении тем ВКР бакалавров',
      'Заслушаны темы выпускных работ.', 'Замечаний нет.', 'Темы ВКР утвердить в полном объёме.',
      '{}', ?, 'manual', NULL, 'Вручную', ?
    )
  `, now, now);

  // 1. Verify STANDARD_AGENDA_TOPICS are available
  assert.ok(STANDARD_AGENDA_TOPICS.length >= 8);
  assert.ok(STANDARD_AGENDA_TOPICS.some((t) => t.id === 'std_load_plans'));
  assert.ok(STANDARD_AGENDA_TOPICS.some((t) => t.id === 'std_vkr_topics'));

  // 2. Query all sources without filter
  const allSources = listAgendaSources(database, workspace.id, '', 500);
  assert.ok(allSources.length >= 9);

  // 3. Search questions across existing meetings
  const foundByMeeting = listAgendaSources(database, workspace.id, 'ВКР бакалавров', 50);
  assert.ok(foundByMeeting.length >= 1);
  const prevMeetingItem = foundByMeeting.find((s) => s.id === 'ai-prev-1');
  assert.ok(prevMeetingItem, 'Должен найти вопрос из предыдущего заседания');
  assert.equal(prevMeetingItem.kind, 'agenda_item');
  assert.ok(prevMeetingItem.label.includes('Протокол №2'));
  assert.equal(prevMeetingItem.heardText, 'Заслушаны темы выпускных работ.');
  assert.equal(prevMeetingItem.decisionText, 'Темы ВКР утвердить в полном объёме.');

  // 4. Copy question from previous meeting into new meeting agenda
  const updatedMeeting = addAgendaItem(database, workspace.id, 'm-new', {
    sourceKind: 'agenda_item',
    sourceId: 'ai-prev-1',
    responsibleRaw: 'Доц. Сидоров'
  });
  assert.ok(updatedMeeting.agenda);
  assert.equal(updatedMeeting.agenda.length, 1);
  const firstAgenda = updatedMeeting.agenda[0];
  assert.equal(firstAgenda.item_no, 1);
  assert.equal(firstAgenda.title, 'Об утверждении тем ВКР бакалавров');
  assert.equal(firstAgenda.heard_text, null);
  assert.equal(firstAgenda.discussed_text, null);
  assert.equal(firstAgenda.decision_text, null);
  assert.equal(JSON.parse(firstAgenda.evidence_json).proposal.decisionText, 'Темы ВКР утвердить в полном объёме.');
  assert.equal(firstAgenda.source_kind, 'agenda_item');

  // 5. Add standard topic preset into new meeting agenda
  const updatedMeeting2 = addAgendaItem(database, workspace.id, 'm-new', {
    sourceKind: 'standard_template',
    sourceId: 'std_load_plans'
  });
  assert.equal(updatedMeeting2.agenda.length, 2);
  const secondAgenda = updatedMeeting2.agenda[1];
  assert.equal(secondAgenda.item_no, 2);
  assert.ok(secondAgenda.title.includes('индивидуальных планов'));
  assert.equal(secondAgenda.heard_text, null);
  assert.equal(secondAgenda.decision_text, null);
  const draft = JSON.parse(secondAgenda.evidence_json).proposal;
  assert.ok(draft.heardText.includes('распределении'));
  assert.ok(draft.decisionText.includes('Утвердить индивидуальные планы'));

  const topic = { proposal: true, title: 'Новый вопрос', decisionText: 'Утвердить', dueDate: '2026-11-01', responsibleRaw: 'Иванов' };
  const ai = addAgendaItem(database, workspace.id, 'm-new', topic).agenda[2];
  assert.equal(ai.decision_text, null);
  assert.equal(JSON.parse(ai.evidence_json).proposal.decisionText, topic.decisionText);
  assert.throws(() => addAgendaItem(database, workspace.id, 'm-new', topic), { code: 'agenda_source_duplicate' });
  assert.equal(database.get('SELECT COUNT(*) AS n FROM decisions').n, 0);
  assert.equal(database.get('SELECT COUNT(*) AS n FROM calendar_items').n, 0);
  updateAgendaItem(database, workspace.id, 'm-new', ai.id, { title: 'Уточнённый проект' });
  assert.equal(database.get("SELECT count(*) n FROM review_items WHERE status = 'open'").n, 2);
  updateAgendaItem(database, workspace.id, 'm-new', ai.id, { decisionText: 'Доработать' });
  assert.equal(database.get('SELECT status FROM decisions WHERE agenda_item_id = ?', ai.id).status, 'confirmed');
  database.close();
  await rm(root, { recursive: true, force: true });
});

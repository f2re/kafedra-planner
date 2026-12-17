import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { listReviewItems, resolveReviewItem } from '../packages/storage/src/reviews.mjs';
import { getOverview } from '../packages/storage/src/overview.mjs';
import { createPerson, persistDirective } from '../packages/work-management/src/service.mjs';
import { getCalendarItem, listCalendarItems, listNotifications, listTasks, updateCalendarItem, undoCalendarItem } from '../packages/calendar/src/service.mjs';
import { listCorrectedPlanFact } from '../packages/plan-fact/src/corrections.mjs';
import { listPersonalNotifications } from '../packages/plan-fact/src/notifications.mjs';
import { generateReportMatchCandidates, listReportMatches } from '../packages/reports/src/service.mjs';

function fixture(t) {
  const db = new Database(':memory:', { migrationsDir: resolve('migrations') });
  t.after(() => db.close());
  const ws = ensureDefaultWorkspace(db).id;
  const addDocument = (title, requestedType) => registerDocument(db, {
    workspaceId: ws, title, requestedType, originalName: title + '.txt',
    mediaType: 'text/plain', detectedFormat: 'text',
    blob: { sha256: title, sizeBytes: 1, storagePath: '/' + title, mediaType: 'text/plain' }
  }).versionId;
  const executorRaw = 'Соколов Андрей Петрович';
  const personId = createPerson(db, ws, { displayName: executorRaw }).id;
  const first = 'Подготовить программу полевых исследований';
  const source = addDocument('Распоряжение', 'directive');
  const { id: directiveId, assignments } = persistDirective(db, {
    workspaceId: ws, documentVersionId: source, documentTitle: 'Распоряжение',
    result: {
      kind: 'directive', issuedAt: '2099-05-01', documentNumber: '85-р',
      assignments: [
        { itemNo: '1', title: first, instructionText: first, dueDate: '2099-05-02', executorRaw },
        { itemNo: '2', title: 'Ремонт', instructionText: 'Согласовать смету ремонта' },
        { itemNo: '3', title: 'Практика', instructionText: 'Организовать практику', dueDate: '2099-05-25', executorRaw }
      ]
    }
  });
  const [early, incomplete, active] = assignments.map((a) => a.id);
  const mark = (id, value) => db.run('UPDATE assignments SET directive_relevance = ? WHERE id = ?', value, id);
  return { db, ws, directiveId, personId, early, incomplete, active, mark, addDocument, first };
}

test('скрытие убирает пункт до LIMIT, снимает риски и напоминания, возврат восстанавливает тот же срок', (t) => {
  const { db, ws, personId, early, active, mark } = fixture(t);
  const now = new Date('2099-05-05T10:00:00Z');
  const calendar = () => listCalendarItems(db, ws, { kind: 'task', limit: 1 });
  const personal = () => listPersonalNotifications(db, ws, { personId, now }).items;
  const dashboard = () => listCorrectedPlanFact(db, ws, { ownerPersonId: personId }, now);
  const entry = calendar()[0];
  assert.equal(entry.source_id, early);
  const original = getCalendarItem(db, ws, entry.id);
  const before = getOverview(db, ws);
  assert.equal(dashboard().summary.overdue, 1);
  assert.ok(personal().some((item) => item.sourceId === early && item.kind === 'executor_risk'));
  assert.ok(listNotifications(db, ws, { now }).some((item) => item.calendarItemId === entry.id));

  for (const decision of ['not_ours', 'unimportant']) {
    mark(early, decision);
    assert.deepEqual(calendar().map((item) => item.source_id), [active]);
    assert.deepEqual(listTasks(db, ws).map((item) => item.source_id), [active]);
    assert.equal(getOverview(db, ws).upcoming, before.upcoming - 1);
    assert.equal(dashboard().summary.overdue, 0);
    assert.deepEqual(dashboard().items.map((item) => item.id), [active]);
    assert.ok(!personal().some((item) => item.sourceId === early));
    assert.ok(!listNotifications(db, ws, { now }).some((item) => item.calendarItemId === entry.id));
    assert.equal(updateCalendarItem(db, ws, entry.id, { status: 'completed' }), null);
    assert.deepEqual(getCalendarItem(db, ws, entry.id), original);

    mark(early, decision === 'not_ours' ? 'ours' : null);
    assert.deepEqual(calendar()[0], entry);
    assert.equal(dashboard().summary.overdue, 1);
    assert.ok(personal().some((item) => item.sourceId === early));
  }
  const changed = updateCalendarItem(db, ws, entry.id, { title: 'Рабочая правка' });
  mark(early, 'not_ours');
  assert.equal(undoCalendarItem(db, ws, entry.id), null);
  assert.deepEqual(getCalendarItem(db, ws, entry.id), changed);
  mark(early, 'ours');
  assert.equal(undoCalendarItem(db, ws, entry.id).title, original.title);
});

test('отметка скрывает только открытые вопросы и подсказки отчёта, сохраняя историю', (t) => {
  const { db, ws, directiveId, early, incomplete, mark, addDocument, first } = fixture(t);
  const issues = listReviewItems(db, ws).filter((item) => item.source_id === incomplete);
  assert.equal(issues.length, 2);
  assert.ok(issues.every((item) => item.directive_id === directiveId));
  resolveReviewItem(db, ws, issues[0].id);
  const before = getOverview(db, ws).reviewOpen;
  mark(incomplete, 'unimportant');
  assert.equal(getOverview(db, ws).reviewOpen, before - 1);
  assert.ok(!listReviewItems(db, ws).some((item) => item.source_id === incomplete));
  assert.ok(listReviewItems(db, ws, 'resolved').some((item) => item.id === issues[0].id));
  mark(incomplete, null);
  assert.ok(listReviewItems(db, ws).some((item) => item.id === issues[1].id));

  const report = (title) => {
    const version = addDocument(title, 'report');
    db.run('UPDATE document_versions SET extracted_text = ? WHERE id = ?', first, version);
    return generateReportMatchCandidates(db, ws, version);
  };
  const candidate = report('Отчёт').find((item) => item.assignment_id === early);
  assert.ok(candidate);
  mark(early, 'not_ours');
  assert.equal(listReportMatches(db, ws, { assignmentId: early }).length, 0);
  report('Другой отчёт');
  mark(early, null);
  assert.deepEqual(listReportMatches(db, ws, { assignmentId: early }).map((item) => item.id), [candidate.id]);
});

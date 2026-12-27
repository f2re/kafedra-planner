import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transitionCalendarProjection } from '../apps/api/src/calendar-completion.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { addAssignmentProgress, createPerson } from '../packages/work-management/src/service.mjs';
import { createPeriodicTaskV2 } from '../packages/work-management/src/periodic-tasks.mjs';
import { createManualPlan, createManualPlanItem } from '../packages/plans/src/manual.mjs';
import { createCalendarItem, undoCalendarItem, updateCalendarItem } from '../packages/calendar/src/service.mjs';
import { listPlanFact } from '../packages/plan-fact/src/service.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'linked-calendar-'));
  const db = new Database(join(root, 'test.sqlite3'), { migrationsDir: resolve('migrations') });
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const ws = ensureDefaultWorkspace(db).id;
  const manager = createPerson(db, ws, { displayName: 'Руководитель кафедры' });
  const executor = createPerson(db, ws, { displayName: 'Исполнитель', managerId: manager.id });
  const outsider = createPerson(db, ws, { displayName: 'Посторонний' });
  const change = (id, status, actor = executor) => transitionCalendarProjection(db, ws, {
    authenticated: true, enabled: true, role: 'staff', personId: actor.id
  }, id, typeof status === 'string' ? { status } : status);
  const projection = (kind, id) => db.get('SELECT * FROM calendar_items WHERE source_kind=? AND source_id=? AND item_kind=\'task\'', kind, id);
  const fact = id => listPlanFact(db, ws, {}).items.find(item => item.id === id);
  return { db, ws, manager, executor, outsider, change, projection, fact };
}

test('Календарь меняет поручение, пункт плана и План / факт атомарно, с проверкой прав и без дублей', t => {
  const { db, ws, manager, executor, outsider, change, projection, fact } = fixture(t);
  const plan = createManualPlan(db, ws, {
    title: 'План кафедры', planKind: 'department', periodKind: 'calendar', yearStart: 2026, ownerPersonId: manager.id
  }, manager.id);
  const item = createManualPlanItem(db, ws, plan.id, {
    title: 'Подготовить отчёт', dueDate: '2026-12-20', executionMode: 'assigned',
    executorPersonIds: [executor.id], controllerPersonId: manager.id
  }, manager.id);
  const id = item.assignment.id;
  const linked = projection('plan_item', item.id);
  const direct = createCalendarItem(db, ws, { kind: 'task', title: item.title, startsAt: '2026-12-20' });
  db.run("UPDATE calendar_items SET source_kind='assignment',source_id=? WHERE id=?", id, direct.id);
  const updates = () => db.all('SELECT * FROM assignment_updates WHERE assignment_id=? ORDER BY rowid', id);
  addAssignmentProgress(db, ws, id, { status: 'open', progressPercent: 35, actorPersonId: executor.id });
  const before = updates().length;
  for (const row of [linked, direct]) {
    assert.throws(() => change(row.id, 'completed', outsider), { status: 403 });
    assert.throws(() => change(row.id, { status: 'completed', title: 'Другое' }), { status: 400 });
  }
  assert.equal(updates().length, before);
  updateCalendarItem(db, ws, direct.id, { startsAt: '2026-12-21' });
  assert.equal(change(linked.id, 'completed').status, 'completed');
  assert.equal(change(direct.id, 'completed').status, 'completed');
  assert.equal(updates().length, before + 1);
  assert.equal(updates().at(-1).actor_person_id, executor.id);
  assert.equal(db.get('SELECT status FROM plan_items WHERE id=?', item.id).status, 'completed');
  assert.equal(fact(id).status, 'completed');
  assert.equal(undoCalendarItem(db, ws, direct.id).status, 'completed');

  assert.equal(change(direct.id, 'open').status, 'open');
  assert.equal(projection('plan_item', item.id).completed_at, null);
  assert.equal(db.get('SELECT completed_at FROM assignments WHERE id=?', id).completed_at, null);
  assert.equal(updates().at(-1).progress_percent, 35);
  assert.equal(fact(id).status, 'open');
  assert.equal(fact(id).progressPercent, 35);
  const track = createManualPlanItem(db, ws, plan.id, { title: 'Без исполнителя', dueDate: '2026-11-20' }, manager.id);
  assert.throws(() => change(projection('plan_item', track.id).id, 'completed', manager), { code: 'calendar_plan_assignment_required' });
  db.run("UPDATE plans SET status='archived' WHERE id=?", plan.id);
  assert.throws(() => change(direct.id, 'completed'), { status: 409 });
  assert.equal(updates().length, before + 2);
});

test('Календарь проверяет исполнителя периодической задачи и обновляет оба рубежа и План / факт', t => {
  const { db, ws, manager, executor, outsider, change, projection, fact } = fixture(t);
  const task = createPeriodicTaskV2(db, ws, {
    ownerPersonId: executor.id, title: 'Сверка показателей', periodKind: 'semester', periodKey: '2027-1',
    startsAt: '2027-01-05', dueDate: '2027-01-18', direction: 'organizational'
  });
  const row = projection('periodic_task', task.id);
  const milestone = () => db.get("SELECT * FROM calendar_items WHERE source_kind='periodic_task_plan' AND source_id=?", task.id);
  assert.throws(() => change(row.id, 'completed', outsider), { status: 403 });
  assert.throws(() => change(milestone().id, 'completed'), { status: 400 });
  assert.equal(change(row.id, 'completed').status, 'completed');
  assert.equal(milestone().status, 'completed');
  assert.equal(fact(task.id).status, 'completed');
  const revision = milestone().revision;
  change(row.id, 'completed');
  assert.equal(milestone().revision, revision);
  assert.equal(change(row.id, 'open', manager).completed_at, null);
  assert.equal(milestone().status, 'confirmed');
  assert.equal(fact(task.id).status, 'open');
});

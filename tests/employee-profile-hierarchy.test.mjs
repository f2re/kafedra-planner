import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { assignmentAccess } from '../packages/access-control/src/service.mjs';
import { listNotifications } from '../packages/calendar/src/service.mjs';
import { createPersonAppointment } from '../packages/organization/src/service.mjs';
import { listPersonalNotifications } from '../packages/plan-fact/src/notifications.mjs';
import { listPlanFact } from '../packages/plan-fact/src/service.mjs';
import { resolvePlanAccess, resolvePlanItemAccess } from '../packages/plans/src/access.mjs';
import { createManualPlan, createManualPlanItem } from '../packages/plans/src/manual.mjs';
import { resolvePlanController } from '../packages/plans/src/auto-assignment.mjs';
import { createPeriodicTaskV2 } from '../packages/work-management/src/periodic-tasks.mjs';
import { persistPlan } from '../packages/plans/src/persist.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createPerson, persistDirective } from '../packages/work-management/src/service.mjs';

const now = new Date('2027-04-13T13:00:00Z');
const dueDate = '2027-04-09';
const context = person => ({ enabled: true, authenticated: true, role: 'manager', personId: person.id });

function fixture(t) {
  const db = new Database(':memory:', { migrationsDir: resolve('migrations') });
  t.after(() => db.close());
  const ws = ensureDefaultWorkspace(db).id;
  const add = (displayName, managerId) => createPerson(db, ws, { displayName, managerId });
  const author = add('Автор');
  const previous = add('Прежний руководитель');
  const head = add('Начальник');
  const direct = add('Заместитель', head.id);
  const staff = add('Иванов Иван Иванович');
  const controller = add('Петров Пётр Петрович');
  const unitId = db.get('SELECT id FROM organizational_units WHERE workspace_id=?', ws).id;
  createPersonAppointment(db, ws, staff.id, { unitId, managerPersonId: direct.id, validFrom: '2020-01-01' });
  // A dated transfer can become effective without a write to the legacy field.
  db.run('UPDATE people SET manager_id=? WHERE id=?', previous.id, staff.id);
  const source = registerDocument(db, {
    workspaceId: ws, title: 'Закрытый документ', originalName: 'file.txt', mediaType: 'text/plain',
    detectedFormat: 'text', blob: { sha256: 'a'.repeat(64), sizeBytes: 10, storagePath: 'file.txt' }
  });
  return { db, ws, source, author, previous, head, direct, staff, controller };
}

test('После перевода доступ к плану, План / факт и напоминания учитывают новую цепочку и явный контроль', t => {
  const { db, ws, source, author, previous, head, direct, staff, controller } = fixture(t);
  const plan = createManualPlan(db, ws, {
    title: 'План', planKind: 'personal', periodKind: 'calendar', yearStart: 2027, ownerPersonId: author.id
  }, author.id);
  const item = createManualPlanItem(db, ws, plan.id, {
    title: 'Сдать отчёт', dueDate, executionMode: 'assigned', executorPersonIds: [staff.id],
    responsiblePersonId: staff.id, controllerPersonId: controller.id
  }, author.id);
  const { assignments } = persistDirective(db, {
    workspaceId: ws, documentVersionId: source.versionId, documentTitle: 'Распоряжение',
    result: { kind: 'directive', issuedAt: '2027-04-01', documentNumber: '85-р', assignments: [
      { itemNo: '1', title: 'Инструктаж', instructionText: 'Провести инструктаж', dueDate,
        executorRaw: staff.display_name, controllerRaw: controller.display_name },
      { itemNo: '2', title: 'Без исполнителя', instructionText: 'Составить график', dueDate }
    ] }
  });
  const facts = person => listPlanFact(db, ws, { managerPersonId: person.id }, now).items;
  const alerts = person => listPersonalNotifications(db, ws, { personId: person.id, now }).items;
  for (const person of [previous, direct, head, controller]) {
    const allowed = person !== previous;
    assert.equal(resolvePlanAccess(db, ws, context(person), plan.id).allowed, allowed);
    assert.equal(resolvePlanItemAccess(db, ws, context(person), item.id, 'edit').allowed, allowed);
    const rows = facts(person);
    assert.deepEqual(new Set(rows.map(row => row.id)), new Set(allowed ? [item.assignment.id, assignments[0].id] : []));
    for (const row of rows) {
      assert.equal(row.owners[0].manager_id, direct.id);
      assert.deepEqual(new Set(row.managerPersonIds), new Set([head.id, direct.id, controller.id]));
    }
    const notifications = alerts(person);
    // A plan row and its assignment now share one actionable alert.
    const calendar = db.get("SELECT id FROM calendar_items WHERE source_kind='plan_item' AND source_id=?", item.id);
    assert.equal(notifications.length, allowed ? 2 : 0);
    assert.equal(notifications.some(alert => alert.sourceId === item.assignment.id
      && alert.calendarItemId === calendar.id), allowed);
    assert.equal(notifications.some(alert => alert.sourceId === assignments[0].id), allowed);
    assert.ok(!notifications.some(alert => alert.sourceId === assignments[1].id));
  }
  assert.equal(listNotifications(db, ws, { personId: previous.id, now }).length, 0);
});

test('Личное напоминание по закрытому плану ведёт только к доступному поручению', t => {
  const { db, ws, source, previous, head, direct, staff } = fixture(t);
  const plan = persistPlan(db, { workspaceId: ws, documentVersionId: source.versionId, result: {
    title: 'Закрытое основание', kind: 'department', periodKind: 'calendar',
    items: [{ sourceItemKey: 'line:4', title: 'Сдать доклад', dueDate, responsibleRaw: staff.display_name }]
  } });
  const itemId = plan.items[0].id;
  const id = db.get('SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id=?', itemId).assignment_id;
  for (const person of [previous, direct, head, staff]) {
    const allowed = assignmentAccess(db, ws, context(person), id).allowed;
    assert.equal(allowed, person !== previous);
    assert.equal(resolvePlanAccess(db, ws, context(person), plan.id).allowed, false);
    const { items } = listPersonalNotifications(db, ws, { personId: person.id, now });
    assert.equal(items.some(alert => alert.sourceKind === 'assignment' && alert.sourceId === id && alert.calendarItemId), allowed);
    for (const hidden of [itemId, plan.id, plan.title, source.documentId, source.versionId]) {
      assert.ok(!JSON.stringify(items).includes(hidden));
    }
    assert.equal(JSON.stringify(items).includes('Сдать доклад'), allowed);
  }
});

test('Автоматический контроль по дате не возвращается к прежнему руководителю при разрыве назначений', t => {
  const { db, ws, previous, head, direct, staff } = fixture(t);
  const control = (person, due_date) => resolvePlanController(db, ws, person.id, { due_date }).personId;
  assert.equal(control(direct, dueDate), head.id);
  assert.equal(control(staff, '2019-12-31'), null);
  assert.equal(control(staff, dueDate), direct.id);
  const periodic = createPeriodicTaskV2(db, ws, {
    title: 'Сверить график', ownerPersonId: staff.id, periodKind: 'quarter', periodKey: '2027-Q2', dueDate
  });
  assert.equal(periodic.manager_person_id, direct.id);
  const { unit_id } = db.get('SELECT unit_id FROM person_appointments WHERE person_id = ?', staff.id);
  createPersonAppointment(db, ws, staff.id, {
    unitId: unit_id, managerPersonId: null, validFrom: '2027-06-01', validTo: '2027-06-30'
  });
  db.run('UPDATE people SET manager_id = ? WHERE id = ?', previous.id, staff.id);
  assert.equal(control(staff, '2027-06-13'), null);
  assert.equal(control(staff, '2027-07-05'), null);
});

test('Обычный срок не дублируется начальству, просрочка поднимается по цепочке с третьего дня', t => {
  const { db, ws, source, previous, head, direct, staff, controller } = fixture(t);
  const { assignments: [task] } = persistDirective(db, {
    workspaceId: ws, documentVersionId: source.versionId, documentTitle: 'Распоряжение',
    result: { kind: 'directive', issuedAt: '2027-04-01', documentNumber: '63-р', assignments: [
      { itemNo: '1', title: 'Подготовить отчёт', instructionText: 'Собрать результаты', dueDate,
        executorRaw: staff.display_name, controllerRaw: controller.display_name }
    ] }
  });
  const alerts = (person, day) => listPersonalNotifications(db, ws, {
    personId: person.id, now: new Date('2027-04-' + String(day).padStart(2, '0') + 'T12:00:00Z')
  }).items;
  assert.equal(alerts(staff, 5).length, 0);
  assert.equal(alerts(staff, 9)[0].kind, 'today');
  for (const person of [head, previous, controller, direct]) assert.equal(alerts(person, 9).length, 0);
  for (const person of [controller, direct]) {
    const items = alerts(person, 10);
    assert.equal(items.length, 1);
    assert.equal(items[0].sourceId, task.id);
    assert.ok(items[0].body.includes(staff.display_name));
  }
  assert.equal(alerts(head, 11).length, 0);
  assert.equal(alerts(head, 12)[0].sourceId, task.id);
  assert.equal(alerts(previous, 12).length, 0);
  db.run("UPDATE assignments SET status = 'cancelled' WHERE id = ?", task.id);
  for (const person of [staff, direct, controller, head]) assert.equal(alerts(person, 13).length, 0);
});

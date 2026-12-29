import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { listNotifications } from '../packages/calendar/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { getAssignmentPlanFact } from '../packages/plan-fact/src/service.mjs';
import { createManualPlan, createManualPlanItem } from '../packages/plans/src/manual.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { persistPlan } from '../packages/plans/src/persist.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createPeriodicTaskV2 } from '../packages/work-management/src/periodic-tasks.mjs';

async function start(t) {
  const root = await mkdtemp(join(tmpdir(), 'personal-work-api-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'true', KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const app = createApp({ database: db, config, logger: { info() {}, error() {} } });
  t.after(async () => {
    app.closeAllConnections();
    await new Promise(done => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const url = 'http://127.0.0.1:' + app.address().port + '/api/';
  const request = async (user, path, body, code = 200, method = body ? 'POST' : 'GET') => {
    const response = await fetch(url + path, {
      method, headers: { 'content-type': 'application/json', ...user?.headers },
      body: body && JSON.stringify(body)
    });
    const value = await response.json();
    assert.equal(response.status, code, path + ' ' + JSON.stringify(value));
    return value;
  };
  async function login(username, role = 'staff', managerId = null) {
    const { id } = createPerson(db, ws, { displayName: username, managerId });
    const password = 'LocalTestPassword27!';
    createAuthAccount(db, ws, { username, password, role, personId: id });
    const login = await fetch(url + 'auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    return { id, headers: { cookie, 'x-csrf-token': (await login.json()).csrfToken } };
  }
  const board = user => request(user, 'personal-work?month=2027-04');
  const move = (user, id, action, expectedStatus, code, kind = 'assignment') =>
    request(user, 'personal-work/transition', { kind, id, action, expectedStatus }, code);
  return { db, ws, request, login, board, move };
}

test('Личная работа привязана к сессии, редактирование согласовано с календарём и повтор безопасен', async t => {
  const { db, ws, request, login, board, move } = await start(t);
  const owner = await login('author');
  const colleague = await login('another');
  const task = { requestId: 'a', kind: 'task', title: 'Собрать материалы', date: '2027-04-03', personId: colleague.id };
  await request(null, 'personal-work', null, 401);
  await request({ headers: { cookie: owner.headers.cookie } }, 'personal-work', task, 403);
  await request(owner, 'personal-work?month=2027-13', null, 400);
  await request(owner, 'personal-work', { ...task, date: '2027-02-29' }, 400);
  const { id } = await request(owner, 'personal-work', task, 201);
  assert.equal((await request(owner, 'personal-work', task)).id, id);
  await request(owner, 'personal-work', { ...task, title: 'Другое' }, 409);
  const own = await board(owner);
  assert.deepEqual(own.tasks.map(t => t.id), [id]);
  assert.equal(own.tasks[0].sourceKind, 'manual');
  const other = await request(colleague, 'personal-work?month=2027-04&personId=' + owner.id);
  assert.deepEqual(other.tasks, []);
  const shared = other.team.find(p => p.id === owner.id).items[0];
  assert.equal(shared.title, task.title);
  assert.equal(shared.id, undefined);
  await move(colleague, id, 'complete', 'open', 403);
  const calendar = () => db.get('SELECT * FROM calendar_items WHERE source_id=?', id);
  const eventId = calendar().id;
  assert.equal((await request(owner, 'calendar/' + eventId)).canEditPersonal, true);
  const admin = await login('admin', 'admin');
  assert.equal((await request(admin, 'calendar/' + eventId)).canEditPersonal, false);
  await request(colleague, 'calendar/' + eventId, null, 403);
  await request(owner, 'calendar/' + eventId, { title: 'Обход' }, 409, 'PATCH');
  const patch = { title: 'Собрать литературу', date: '', revision: own.tasks[0].revision };
  await request(colleague, 'personal-work/tasks/' + id, patch, 403, 'PATCH');
  await request(owner, 'personal-work/tasks/' + id, patch, 200, 'PATCH');
  await request(owner, 'personal-work/tasks/' + id, { ...patch, title: 'Устарело' }, 409, 'PATCH');
  await move(owner, id, 'start', 'open');
  await move(owner, id, 'start', 'open');
  assert.equal(calendar().status, 'cancelled');
  assert.ok(!(await request(owner, 'tasks')).items.some(item => item.id === eventId));
  assert.equal(db.get('SELECT count(*) AS n FROM assignment_updates WHERE assignment_id = ?', id).n, 1);
  await move(owner, id, 'complete', 'open', 409);
  const [started] = (await board(owner)).tasks;
  assert.equal(started.status, 'in_progress');
  assert.equal(started.dueDate, null);
  await request(owner, 'personal-work/tasks/' + id,
    { title: patch.title, date: '2027-04-12', revision: started.revision }, 200, 'PATCH');
  assert.equal(calendar().id, eventId);
  assert.equal(calendar().starts_at, '2027-04-12');
  assert.equal(calendar().status, 'in_progress');
  assert.equal(calendar().title, patch.title);
  await request(owner, 'calendar/' + eventId, { status: 'completed' }, 200, 'PATCH');
  assert.equal((await board(owner)).tasks[0].status, 'completed');
  assert.equal(getAssignmentPlanFact(db, ws, id).progressPercent, 100);
  await move(owner, id, 'reopen', 'completed');
  assert.equal(calendar().completed_at, null);
  assert.equal(getAssignmentPlanFact(db, ws, id).progressPercent, 0);
});

test('Занятость видна, а изменение и уведомление о событии доступны владельцу', async t => {
  const { db, ws, request, login, board } = await start(t);
  const owner = await login('owner');
  const other = await login('colleague');
  const event = { kind: 'event', title: 'Встреча', date: '2027-04-02', requestId: 'b',
    startTime: '09:30', endTime: '10:15', ownerPersonId: other.id };
  await request(owner, 'personal-work', { ...event, endTime: '08:00' }, 400);
  const { id } = await request(owner, 'personal-work', event, 201);
  assert.equal((await request(owner, 'personal-work', event)).id, id);
  const [saved] = (await board(owner)).events;
  assert.equal(saved.id, id);
  assert.equal(saved.startsAt, '2027-04-02T09:30');
  assert.equal(saved.endsAt, '2027-04-02T10:15');
  const colleague = await board(other);
  assert.deepEqual(colleague.events, []);
  assert.equal(colleague.team.find(p => p.id === owner.id).items[0].title, event.title);
  assert.ok(!(await request(other, 'calendar')).items.some(item => item.id === id));
  const notifications = user => listNotifications(db, ws, { now: new Date('2027-04-02T07:00:00Z'), personId: user.id });
  assert.ok(notifications(owner).some(item => item.calendarItemId === id));
  assert.ok(!notifications(other).some(item => item.calendarItemId === id));
  const patch = { revision: 1, title: 'Консультация', startsAt: '2027-04-04', endsAt: null, allDay: true };
  const path = 'calendar/' + id;
  assert.equal((await request(owner, path)).canEditPersonal, true);
  await request(other, path, null, 403);
  await request(other, path, patch, 403, 'PATCH');
  await request(owner, path, { ...patch, startsAt: '2027-04-31' }, 400, 'PATCH');
  await request(owner, path, patch, 200, 'PATCH');
  await request(owner, path, { ...patch, title: 'Старая правка' }, 409, 'PATCH');
  await request(other, path + '/undo', {}, 403);
  assert.equal((await board(owner)).events[0].allDay, true);
  await request(owner, path, { status: 'cancelled', revision: 2 }, 200, 'PATCH');
  assert.deepEqual((await board(owner)).events, []);
  assert.deepEqual((await board(other)).team.find(p => p.id === owner.id).items, []);
});

test('Доска отражает только исполнение, скрывает чужие источники, синхронизирует план и периодические задачи', async t => {
  const { db, ws, login, board, move } = await start(t);
  const manager = await login('manager', 'manager');
  const staff = await login('staff', 'staff', manager.id);
  const other = await login('outsider');
  const plan = createManualPlan(db, ws, {
    title: 'Закрытый план', planKind: 'personal', periodKind: 'calendar', yearStart: 2027, ownerPersonId: manager.id
  }, manager.id);
  const item = createManualPlanItem(db, ws, plan.id, {
    title: 'Секретное поручение', dueDate: '2027-04-12', direction: 'science', executionMode: 'assigned',
    executorPersonIds: [staff.id], responsiblePersonId: staff.id, controllerPersonId: manager.id
  }, manager.id);
  const task = createPeriodicTaskV2(db, ws, {
    ownerPersonId: staff.id, title: 'Отчёт лаборатории', dueDate: '2027-04-15', periodKind: 'semester', periodKey: '2027-1'
  });
  const id = item.assignment.id;
  assert.deepEqual((await board(staff)).tasks.map(t => t.id), [id, task.id]);
  assert.deepEqual((await board(manager)).tasks, []);
  assert.equal((await board(manager)).team.find(p => p.id === staff.id).items[0].title, item.title);
  const stranger = await board(other);
  assert.deepEqual(stranger.team.find(p => p.id === staff.id).items.map(e => e.title), ['Занят', 'Занят']);
  for (const hidden of [plan.title, item.title, id, task.title, task.id]) assert.ok(!JSON.stringify(stranger).includes(hidden));
  await move(manager, id, 'start', 'open', 403);
  await move(staff, id, 'start', 'open');
  await move(staff, id, 'complete', 'in_progress');
  const planCalendar = () => db.get("SELECT * FROM calendar_items WHERE source_kind='plan_item' AND source_id=?", item.id);
  assert.equal(planCalendar().status, 'completed');
  assert.equal(db.get('SELECT status FROM plan_items WHERE id=?', item.id).status, 'completed');
  assert.equal(getAssignmentPlanFact(db, ws, id).progressPercent, 100);
  await move(staff, id, 'reopen', 'completed');
  assert.equal(planCalendar().status, 'open');
  db.run("UPDATE plans SET status='archived' WHERE id=?", plan.id);
  await move(staff, id, 'complete', 'open', 403);
  assert.deepEqual((await board(staff)).tasks.map(t => t.id), [task.id]);
  await move(other, task.id, 'start', 'open', 403, 'periodic_task');
  await move(staff, task.id, 'start', 'open', 200, 'periodic_task');
  await move(staff, task.id, 'complete', 'in_progress', 200, 'periodic_task');
  assert.equal((await board(staff)).tasks[0].status, 'completed');
  await move(staff, task.id, 'reopen', 'completed', 200, 'periodic_task');
  assert.equal((await board(staff)).tasks[0].status, 'open');
});

test('Доступ к поручению из закрытого плана не раскрывает сам план в карточке и поиске', async t => {
  const { db, ws, request, login, board } = await start(t);
  const staff = await login('executor');
  const outsider = await login('observer');
  const admin = await login('admin', 'admin');
  const { versionId, documentId } = registerDocument(db, {
    workspaceId: ws, title: 'Закрытый документ', originalName: 'plan.txt',
    mediaType: 'text/plain', detectedFormat: 'text',
    blob: { sha256: 'a'.repeat(64), sizeBytes: 25, storagePath: 'plan.txt' }
  });
  const plan = persistPlan(db, { workspaceId: ws, documentVersionId: versionId, result: {
    title: 'Закрытое основание', kind: 'department', periodKind: 'calendar',
    items: [{ sourceItemKey: 'line:4', title: 'Сдать доклад', dueDate: '2027-04-09', responsibleRaw: 'executor' }]
  } });
  const id = db.get('SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id = ?', plan.items[0].id).assignment_id;
  const url = 'assignments/' + id;
  await request(outsider, url, null, 403);
  assert.equal((await request(admin, url)).plan_id, plan.id);
  assert.equal((await board(staff)).tasks[0].sourceId, null);
  await request(staff, 'plans/' + plan.id, null, 403);
  for (const record of [
    await request(staff, url),
    (await request(staff, 'assignments')).items[0],
    (await request(staff, 'work/search')).items.find(item => item.id === id),
    await request(staff, url + '/progress', { status: 'completed', progressPercent: 100 })
  ]) {
    assert.equal(record.restrictedSource, true);
    assert.equal(record.title, 'Сдать доклад');
    for (const value of [plan.id, plan.title, plan.items[0].id, documentId, versionId, 'Закрытый документ']) {
      assert.ok(!JSON.stringify(record).includes(value));
    }
  }
  assert.equal((await request(admin, url)).status, 'completed');
  assert.equal((await request(admin, url)).evidence.planId, plan.id);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { managesPerson } from '../packages/auth/src/policy.mjs';
import {
  createOrganizationPosition, createPersonAppointment, listPersonAppointments, resolvePersonAppointment
} from '../packages/organization/src/service.mjs';
import { listEmployeeProfiles, registerEmployee, saveEmployeeProfile } from '../packages/organization/src/employee-profiles.mjs';
import { previousDay, today } from '../packages/organization/src/shared.mjs';

const url = '/api/organization/profiles';

test('Профили · права сессии, актуальная ветвь, независимые специализации, аудит и конфликты', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-profile-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'true', KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: resolve('migrations') });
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
  const base = 'http://127.0.0.1:' + app.address().port;
  const json = { 'content-type': 'application/json' };
  async function login(username, role) {
    const password = 'ProfileTest2026';
    const { id } = createPerson(db, ws, { displayName: username, position: 'Доцент' });
    createAuthAccount(db, ws, { username, password, personId: id, role });
    const response = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username, password })
    });
    assert.equal(response.status, 200);
    return { id, cookie: response.headers.get('set-cookie').split(';')[0], token: (await response.json()).csrfToken };
  }
  async function request(user, path, body, status = 200) {
    const response = await fetch(base + path, {
      method: body ? (path === '/api/people' ? 'POST' : 'PUT') : 'GET',
      headers: { ...json, cookie: user?.cookie || '', 'x-csrf-token': user?.token || '', 'x-workspace-id': 'other' },
      body: body ? JSON.stringify(body) : undefined
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const admin = await login('admin', 'admin');
  const head = await login('head', 'manager');
  const deputy = await login('deputy', 'manager');
  const staff = await login('employee', 'staff');
  const peer = await login('peer', 'staff');
  db.run("INSERT INTO workspaces(id, code, name, created_at) VALUES ('other', 'other', 'Другое', datetime('now'))");
  const foreign = createPerson(db, 'other', { displayName: 'Иной сотрудник' });
  const { items } = await request(admin, url);
  assert(!items.some(row => row.personId === foreign.id));
  const profile = person => items.find(row => row.personId === person.id);
  const body = (person, manager, directions = []) => ({
    revision: profile(person).revision, managerPersonId: manager?.id || null, directions
  });
  const path = person => url + '/' + person.id;
  const change = body(staff, deputy, ['science', 'education', 'science']);
  await request(null, url, null, 401);
  for (const user of [head, staff]) {
    await request(user, url, null, 403);
    await request(user, path(staff), change, 403);
    await request(user, '/api/people', { displayName: 'employee', managerId: user.id }, 403);
  }
  await request({ ...admin, token: null }, path(staff), change, 403);
  await request(admin, path(foreign), change, 404);
  await request(admin, path(staff), body(staff, foreign), 404);
  await request(admin, path(staff), body(staff, peer), 404);
  await request(admin, path(staff), body(staff, staff), 409);
  await request(admin, path(staff), body(staff, head, ['unknown']), 400);
  await request(admin, '/api/people', { displayName: 'employee', managerId: head.id }, 409);
  await request(admin, '/api/people', { displayName: 'Новый', managerId: foreign.id }, 404);
  assert.equal(db.get("SELECT id FROM people WHERE display_name='Новый'"), undefined);
  const added = await request(admin, '/api/people', { displayName: 'Новый', createOnly: true }, 201);
  assert.equal(added.workspace_id, ws);
  await request(admin, '/api/people', { displayName: 'Новый', createOnly: true }, 409);

  await request(admin, path(deputy), body(deputy, head));
  const saved = await request(admin, path(staff), change);
  assert.deepEqual(saved.directions, ['education', 'science']);
  assert.equal(saved.managerPersonId, deputy.id);
  assert.equal((await request(admin, path(staff), change)).revision, saved.revision);
  assert.equal(db.get("SELECT count(*) AS n FROM audit_log WHERE action='organization.profile_updated' AND subject_id=?", staff.id).n, 1);
  assert.equal(resolvePersonAppointment(db, ws, staff.id).position_name, 'Доцент');
  assert.equal(managesPerson(db, ws, deputy.id, staff.id), true);
  assert.equal(managesPerson(db, ws, head.id, staff.id), true);
  assert.equal((await request(head, '/api/auth/me')).subordinates.find(p => p.id === staff.id).depth, 2);
  const cycle = await request(admin, path(head), body(head, deputy, ['digital']), 409);
  assert.equal(cycle.error.code, 'organization_manager_cycle');
  assert.deepEqual((await request(admin, url)).items.find(p => p.personId === head.id).directions, []);
  await request(admin, path(staff), body(staff, null), 409);
  const cleared = await request(admin, path(staff), { revision: saved.revision, managerPersonId: null, directions: [] });
  assert.deepEqual(cleared.directions, []);
  assert.equal(cleared.managerPersonId, null);
  assert.equal(managesPerson(db, ws, head.id, staff.id), false);
  assert.equal(listPersonAppointments(db, ws, staff.id).length, 1);
  const audit = db.get("SELECT * FROM audit_log WHERE action='organization.profile_updated' AND subject_id=? ORDER BY rowid DESC LIMIT 1", staff.id);
  assert.equal(audit.actor, admin.id);
  assert.deepEqual(JSON.parse(audit.details_json).previous, { managerPersonId: deputy.id, directions: ['education', 'science'] });
  db.run('UPDATE auth_accounts SET is_active=0 WHERE person_id=?', deputy.id);
  await request(admin, path(staff), { ...change, revision: cleared.revision }, 404);
  assert.deepEqual(db.foreignKeyCheck(), []);
});

test('Профиль без отдельных входов · кадровая история, предстоящий перевод и срок полномочий', () => {
  const db = new Database(':memory:', { migrationsDir: resolve('migrations') });
  try {
    const ws = ensureDefaultWorkspace(db).id;
    const unitId = db.get('SELECT id FROM organizational_units WHERE workspace_id=?', ws).id;
    const options = { accounts: false, actor: null };
    const add = displayName => registerEmployee(db, ws, { displayName }, options);
    const old = add('Прежний руководитель');
    const current = add('Текущий руководитель');
    const next = add('Следующий руководитель');
    const employee = add('Сотрудник');
    const positionId = createOrganizationPosition(db, ws, { name: 'Профессор' }).id;
    createPersonAppointment(db, ws, employee.id, {
      managerPersonId: old.id, unitId, positionId, validFrom: '2020-01-01'
    });
    createPersonAppointment(db, ws, employee.id, {
      managerPersonId: next.id, unitId, positionId, validFrom: '2099-01-01'
    });
    const change = (person, manager) => saveEmployeeProfile(db, ws, person.id, {
      revision: listEmployeeProfiles(db, ws, false).items.find(p => p.personId === person.id).revision,
      managerPersonId: manager.id, directions: ['science']
    }, options);
    assert.throws(() => change(next, employee), /organization_manager_cycle/u);
    change(employee, current);
    const rows = listPersonAppointments(db, ws, employee.id);
    assert.deepEqual(rows.map(p => p.manager_person_id), [next.id, current.id, old.id]);
    assert.deepEqual(rows.map(p => p.position_id), [positionId, positionId, positionId]);
    assert.equal(rows[2].valid_to, previousDay(today()));
    assert.equal(rows[1].valid_to, '2098-12-31');
    assert.equal(managesPerson(db, ws, old.id, employee.id), false);
    assert.equal(managesPerson(db, ws, current.id, employee.id), true);
    assert.equal(managesPerson(db, ws, next.id, employee.id), false);
    // Simulate a stale projection after time has advanced past the appointment.
    db.run('UPDATE people SET manager_id=? WHERE id=?', current.id, old.id);
    createPersonAppointment(db, ws, old.id, {
      managerPersonId: current.id, unitId, validFrom: '2020-01-01', validTo: '2021-01-01'
    });
    db.run('UPDATE people SET manager_id=? WHERE id=?', current.id, old.id);
    assert.equal(managesPerson(db, ws, current.id, old.id), false);
  } finally { db.close(); }
});

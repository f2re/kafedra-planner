import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { pointSuggestion } from '../packages/directive-archive/src/points.mjs';
import { listEmployeeProfiles, saveEmployeeProfile } from '../packages/organization/src/employee-profiles.mjs';
import { undoPlanItemCorrection, updatePlanItem } from '../packages/plans/src/corrections.mjs';
import { extractPlan } from '../packages/plans/src/extractor.mjs';
import { persistPlan } from '../packages/plans/src/persist.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { extractDirective } from '../packages/work-management/src/extractor.mjs';
import { updateAssignmentResponsibility } from '../packages/work-management/src/responsibility.mjs';
import { addAssignmentProgress, createPerson, persistDirective } from '../packages/work-management/src/service.mjs';

const choice = ({ kind, id, revision }, personId) => ({ kind, id, revision, personId });

async function fixture(t, accounts = false) {
  const root = await mkdtemp(join(tmpdir(), 'specialty-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: String(accounts), KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const app = createApp({ database: db, config, logger: { info() {}, error() {} } });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = 'http://127.0.0.1:' + app.address().port + '/api/';
  t.after(async () => {
    app.closeAllConnections();
    await new Promise(done => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  function profile(personId, managerPersonId, directions) {
    const { revision } = listEmployeeProfiles(db, ws, accounts).items.find(p => p.personId === personId);
    saveEmployeeProfile(db, ws, personId, { revision, managerPersonId, directions }, { accounts, actor: null });
  }
  async function person(displayName, role, manager = null, directions = []) {
    const id = createPerson(db, ws, { displayName }).id;
    let headers = {};
    if (role) {
      const password = 'ReviewTest2027!';
      createAuthAccount(db, ws, { personId: id, username: displayName, password, role });
      const login = await fetch(base + 'auth/login', { method: 'POST', body: JSON.stringify({ username: displayName, password }) });
      assert.equal(login.status, 200);
      headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'x-csrf-token': (await login.json()).csrfToken };
    }
    profile(id, manager?.id ?? null, directions);
    return { id, headers };
  }
  function source(name) {
    return registerDocument(db, {
      workspaceId: ws, title: name, originalName: name + '.txt', mediaType: 'text/plain', detectedFormat: 'text',
      blob: { sha256: name, sizeBytes: 50, storagePath: join(root, name) }
    });
  }
  function directive(number, lines) {
    const result = extractDirective(['Распоряжение № ' + number, 'Поручаю:',
      ...lines.map((text, i) => (i + 1) + '. ' + text)].join('\n'));
    return persistDirective(db, { workspaceId: ws, documentVersionId: source(number).versionId, result });
  }
  function plan(name, lines, requestedType = 'department_plan') {
    const result = extractPlan({ title: name, requestedType, text: 'План на 2027 год',
      blocks: lines.map((text, i) => ({ text, locator: { line: i + 1 } })) });
    const { versionId, documentId } = source(name);
    const plan = persistPlan(db, { workspaceId: ws, documentVersionId: versionId, result });
    return { ...plan, documentId };
  }
  async function request(user, items, status = 200) {
    const response = await fetch(base + 'specialty-proposals' + (items ? '/approve' : ''), {
      method: items ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...user?.headers },
      body: items ? JSON.stringify({ items }) : undefined
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value.items;
  }
  return { db, ws, person, profile, directive, plan, request, config };
}

test('Повседневные задачи распознаются в распоряжениях и планах одинаково', async t => {
  const { person, directive, plan, request } = await fixture(t);
  const owner = await person('Хозяйственная часть', null, null, ['everyday']);
  directive('105', ['Организовать ремонт аудитории до 28.02.2027.']);
  plan('План работ', ['1. Проверить инвентарь до 10 марта 2027']);
  const items = await request();
  assert.deepEqual(items.map(i => i.kind).sort(), ['assignment', 'plan_item']);
  assert.ok(items.every(i => i.direction === 'everyday' && i.candidates[0].id === owner.id));
});

test('Назначение по науке сохраняет точные и неразобранные ФИО, источник и ручные решения', async t => {
  const { db, ws, person, directive, plan, request, config } = await fixture(t);
  const scientist = await person('Специалист', null, null, ['science', 'organizational']);
  const original = await person('Петров Пётр Петрович');
  const d = directive('101', [
    'Подготовить отчёт по науке до 28.02.2027. Соисполнитель: Петров Пётр Петрович.',
    'Представить итоги НИР. Исполнитель: кафедра метеорологии.',
    'Подготовить научный доклад. Ответственный: Сидоров С.С.',
    'Подготовить научный отчёт. Исполнитель: Петров Пётр Петрович.',
    'Выполнить планирование.',
    'Представить статью.',
    'Направить список публикаций.',
    'Смирнову С.С. представить результаты исследований.'
  ]);
  const [, , , exact, , removed, hidden] = d.assignments;
  assert.equal(d.assignments[0].direction, 'science');
  assert.equal(d.assignments[4].direction, 'organizational');
  // Re-evaluate old catch-all rows too, without re-importing the source.
  db.run("UPDATE assignments SET direction='organizational' WHERE id=?", d.assignments[0].id);
  db.run("UPDATE calendar_items SET category='organizational' WHERE source_id=?", d.assignments[0].id);
  db.run("UPDATE entity_facets SET text_value='organizational' WHERE source_id=? AND facet_name='direction'", d.assignments[0].id);
  for (const executorPersonId of [original.id, null]) {
    updateAssignmentResponsibility(db, ws, removed.id, { reason: 'Решение руководителя', executorPersonId });
  }
  db.run("UPDATE assignments SET directive_relevance='not_ours' WHERE id=?", hidden.id);
  const p = plan('План кафедры', ['1. Подготовить доклад по науке до 10 марта 2027']);
  updatePlanItem(db, ws, p.id, p.items[0].id, { description: 'Правка до согласования' });
  plan('Индивидуальный план', ['1. Представить результаты НИР до 11 марта 2027'], 'personal_plan');
  const evidence = () => db.all('SELECT id, evidence_json FROM assignments WHERE directive_id=? ORDER BY id', d.id);
  const before = evidence();
  const items = await request();
  assert.equal(items.length, 3, JSON.stringify(items));
  assert.deepEqual(items.map(i => i.direction), ['science', 'science', 'science']);
  assert.ok(items.some(i => i.responsibleRaw === 'кафедра метеорологии'));
  assert.ok(items.every(i => i.candidates.length === 1 && i.candidates[0].id === scientist.id));
  assert.equal(db.get('SELECT count(*) AS n FROM plan_item_assignments').n, 0);
  const decisions = items.map(item => choice(item, scientist.id));
  const saved = await request(null, decisions);
  assert.ok(saved.every(i => i.ok), JSON.stringify(saved));
  assert.deepEqual(await request(null, decisions), saved);
  assert.deepEqual(await request(), []);
  assert.equal(db.get('SELECT count(*) AS n FROM audit_log WHERE action=?', 'assignment.specialty_approved').n, 3);
  assert.equal(db.get('SELECT direction FROM assignments WHERE id=?', d.assignments[0].id).direction, 'science');
  assert.equal(db.get('SELECT category FROM calendar_items WHERE source_id=?', d.assignments[0].id).category, 'science');
  assert.equal(db.get("SELECT text_value FROM entity_facets WHERE source_id=? AND facet_name='direction'", d.assignments[0].id).text_value, 'science');
  assert.equal(db.get(`SELECT json_extract(details_json, '$.sourceDirection') AS original FROM audit_log
    WHERE action='assignment.specialty_approved' AND subject_id=?`, d.assignments[0].id).original, 'organizational');
  assert.equal(db.get('SELECT person_id FROM assignment_executors WHERE assignment_id=?', exact.id).person_id, original.id);
  assert.equal(db.get("SELECT person_id FROM assignment_executors WHERE assignment_id=? AND role='coexecutor'",
    d.assignments[0].id).person_id, original.id);
  assert.deepEqual(evidence(), before);
  assert.equal(db.get("SELECT count(*) AS n FROM review_items WHERE source_id=? AND status='open' AND issue_code='executor_unresolved'",
    d.assignments[1].id).n, 0);
  const planTask = saved.find(i => i.kind === 'plan_item');
  assert.equal(planTask.id, p.items[0].id);
  undoPlanItemCorrection(db, ws, p.id, planTask.id);
  updatePlanItem(db, ws, p.id, planTask.id, { description: 'Уточнение темы доклада' });
  assert.equal(db.get('SELECT responsible_person_id FROM plan_items WHERE id=?', planTask.id).responsible_person_id, scientist.id);
  addAssignmentProgress(db, ws, planTask.assignmentId, { actorPersonId: scientist.id, status: 'completed' });
  assert.equal(db.get('SELECT status FROM plan_items WHERE id=?', planTask.id).status, 'completed');
  assert.equal(db.get('SELECT status FROM calendar_items WHERE source_id=?', planTask.id).status, 'completed');
  const next = directive('105', ['Представить итоги НИР. Исполнитель: кафедра метеорологии.']);
  const { suggestion } = await pointSuggestion(db, ws, { enabled: false }, next.id, next.assignments[0].id, config);
  assert.equal(suggestion.exampleCount, 0);
  const edited = plan('Уточнённое направление', ['1. Подготовить доклад по науке до 25 апреля 2027']);
  updatePlanItem(db, ws, edited.id, edited.items[0].id, { direction: 'organizational' });
  assert.equal((await request()).find(i => i.id === edited.items[0].id).direction, 'organizational');
});

test('Руководитель видит свою ветвь и только разрешённые пункты. Перевод, отзыв доступа и отключение проверяются при записи', async t => {
  const { db, ws, person, profile, directive, plan, request } = await fixture(t, true);
  const admin = await person('administrator', 'admin');
  const head = await person('chief', 'manager');
  const deputy = await person('deputy', 'manager', head);
  const worker = await person('scientist', 'staff', deputy, ['science']);
  const other = await person('second', 'staff', null, ['science']);
  await person('Без аккаунта', null, null, ['science']);
  const d = directive('102', ['Подготовить отчёт по науке.', 'Направить список публикаций.']);
  const restricted = directive('103', ['Представить статью.', 'Скрытый отчёт по науке.']);
  updateAssignmentResponsibility(db, ws, restricted.assignments[0].id,
    { controllerPersonId: deputy.id, reason: 'Один пункт' });
  const grant = role => setObjectAccess(db, ws, 'directive', d.id, {
    ownerPersonId: head.id, grants: [{ role, personId: deputy.id }]
  });
  grant('controller');
  const p = plan('План', ['1. Подготовить доклад по науке до 1 февраля 2027']);
  setObjectAccess(db, ws, 'document', p.documentId, { ownerPersonId: head.id, grants: [] });
  await request(null, null, 401);
  await request(worker, null, 403);
  const all = await request(admin);
  assert.equal(all.length, 5);
  assert.deepEqual(new Set(all[0].candidates.map(c => c.id)), new Set([worker.id, other.id]));
  const branch = await request(head);
  assert.equal(branch.length, 4);
  assert.ok(branch.every(i => i.candidates.length === 1 && i.candidates[0].id === worker.id));
  const visible = await request(deputy);
  assert.equal(visible.length, 3);
  assert.ok(!JSON.stringify(visible).includes('Скрытый'));
  const target = visible.find(i => i.sourceId === d.id);
  const input = choice(target, worker.id);
  await request(worker, [input], 403);
  await request({ headers: { cookie: deputy.headers.cookie } }, [input], 403);
  assert.equal((await request(deputy, [choice(target, other.id)]))[0].ok, false);
  grant('reader');
  assert.equal((await request(deputy, [input]))[0].ok, false);
  grant('controller');
  profile(worker.id, head.id, ['science']);
  assert.equal((await request(deputy, [input]))[0].ok, false);
  assert.equal((await request(head, [input]))[0].ok, false);
  const fresh = choice((await request(head)).find(i => i.id === target.id), worker.id);
  db.run('UPDATE auth_accounts SET is_active=0 WHERE person_id=?', worker.id);
  assert.equal((await request(head, [fresh]))[0].ok, false);
  db.run('UPDATE auth_accounts SET is_active=1 WHERE person_id=?', worker.id);
  assert.equal((await request(head, [fresh]))[0].ok, true);
  assert.equal(db.get('SELECT person_id FROM assignment_executors WHERE assignment_id=?', target.id).person_id, worker.id);
});

test('Подтверждение пакета откатывает только ошибочную строку, не применяет устаревший выбор и не дублирует назначение', async t => {
  const { db, person, directive, request, profile } = await fixture(t);
  const worker = await person('Первый', null, null, ['science']);
  const d = directive('104', ['Подготовить научный доклад.', 'Направить статью.', 'Представить итоги НИР.']);
  const old = (await request()).map(item => choice(item, worker.id));
  const other = await person('Второй', null, null, ['science']);
  assert.equal((await request(null, [old[0]]))[0].ok, false);
  const items = await request();
  const choices = items.map(item => choice(item, other.id));
  db.run("UPDATE assignments SET title='Уточнение' WHERE id=?", choices[0].id);
  db.db.exec(`CREATE TRIGGER refuse_one BEFORE INSERT ON audit_log
    WHEN NEW.action = 'assignment.specialty_approved' AND NEW.subject_id = '${choices[1].id}'
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
  const results = await request(null, [null, ...choices, choices[2]]);
  assert.deepEqual(results.map(r => r.ok), [false, false, false, true, true]);
  assert.equal(db.get('SELECT count(*) n FROM assignment_executors').n, 1);
  assert.equal(db.get('SELECT count(*) n FROM audit_log WHERE action=?', 'assignment.responsibility_changed').n, 1);
  assert.equal(db.get("SELECT count(*) n FROM review_items WHERE issue_code='executor_missing' AND status='open'").n, 2);
  profile(other.id, null, []);
  assert.equal((await request(null, [choices[1]]))[0].ok, false);
  db.run("UPDATE directives SET status='archived' WHERE id=?", d.id);
  assert.deepEqual(await request(), []);
  assert.equal((await request(null, [choices[0]]))[0].ok, false);
});

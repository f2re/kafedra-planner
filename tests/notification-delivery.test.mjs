import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { acquireJob, completeJob, failJob } from '../packages/storage/src/jobs.mjs';
import { listPersonalNotifications, setPersonalNotificationState } from '../packages/plan-fact/src/notifications.mjs';
import {
  getDeliveryDiagnostics,
  materializeNotificationDeliveries,
  processNotificationDeliveryJob,
  retryNotificationDelivery,
  saveDeliveryProfile
} from '../packages/notifications/src/service.mjs';
import { sendSmtpMessage } from '../packages/notifications/src/smtp.mjs';
import { sendTelegramMessage } from '../packages/notifications/src/telegram.mjs';

const migrationsDir = resolve('migrations');
const baseConfig = {
  notificationDeliveryEnabled: true,
  notificationDefaultTimezone: 'Europe/Moscow',
  smtpHost: 'mail.local', smtpPort: 25, smtpSecure: false, smtpStartTls: false,
  smtpRequireTls: false, smtpRejectUnauthorized: true, smtpUsername: '', smtpPassword: '',
  smtpFrom: 'kafedra@example.test', smtpTimeoutMs: 5000,
  telegramBotToken: '', telegramApiBase: 'https://api.telegram.org', telegramTimeoutMs: 5000
};

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'kafedra-notification-delivery-'));
  const database = new Database(join(dir, 'test.sqlite3'), { migrationsDir });
  const workspace = ensureDefaultWorkspace(database);
  const createdAt = '2026-01-01T09:00:00.000Z';
  database.run(`INSERT INTO people(id, workspace_id, display_name, normalized_name, email, position, created_at, updated_at)
    VALUES ('delivery-manager',?,'Иванов Иван Иванович','иванов иван иванович','manager@example.test','заведующий',?,?)`, workspace.id, createdAt, createdAt);
  database.run(`INSERT INTO people(id, workspace_id, display_name, normalized_name, email, position, manager_id, created_at, updated_at)
    VALUES ('delivery-owner',?,'Петров Пётр Петрович','петров петр петрович','owner@example.test','доцент','delivery-manager',?,?)`, workspace.id, createdAt, createdAt);
  createAuthAccount(database, workspace.id, {
    personId: 'delivery-owner', username: 'delivery-owner', password: 'OwnerPassword2026', role: 'staff'
  }, createdAt);
  createAuthAccount(database, workspace.id, {
    personId: 'delivery-manager', username: 'delivery-manager', password: 'ManagerPassword2026', role: 'manager'
  }, createdAt);
  database.run(`INSERT INTO assignments(id, workspace_id, title, instruction_text, due_date, direction, priority, status, expected_result, report_required, confidence, evidence_json, created_at, updated_at)
    VALUES ('delivery-assignment',?,'Подготовить отчёт','Подготовить отчёт до срока','2026-08-05','science','high','open','Отчёт',1,1,'{}',?,?)`, workspace.id, createdAt, createdAt);
  database.run(`INSERT INTO assignment_executors(assignment_id, person_id, executor_raw, role, created_at)
    VALUES ('delivery-assignment','delivery-owner','Петров Пётр Петрович','executor',?)`, createdAt);
  database.run(`INSERT INTO assignment_executors(assignment_id, person_id, executor_raw, role, created_at)
    VALUES ('delivery-assignment','delivery-manager','Иванов Иван Иванович','controller',?)`, createdAt);
  database.run(`INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, category, importance, status, item_kind, revision, created_at, updated_at)
    VALUES ('delivery-calendar',?,'assignment','delivery-assignment','Подготовить отчёт','2026-08-05','science','high','open','task',1,?,?)`, workspace.id, createdAt, createdAt);
  return { dir, database, workspace };
}

test('outbox создаётся атомарно один раз, автоматические повторы завершаются до ручного retry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-07T12:00:00Z') });
  const { dir, database, workspace } = await fixture();
  try {
    saveDeliveryProfile(database, workspace.id, 'delivery-owner', {
      smtpEnabled: true, emailAddress: 'owner@example.test', immediateEnabled: true,
      quietHoursEnabled: false, timezone: 'Europe/Moscow'
    }, baseConfig);
    saveDeliveryProfile(database, workspace.id, 'delivery-manager', {
      smtpEnabled: true, emailAddress: 'manager@example.test', immediateEnabled: true,
      quietHoursEnabled: false, timezone: 'Europe/Moscow'
    }, baseConfig);

    const now = new Date('2026-08-07T12:00:00.000Z');
    const first = materializeNotificationDeliveries(database, baseConfig, now);
    assert.equal(first.status, 'ok');
    assert.equal(first.created, 2);
    assert.equal(database.get(`SELECT COUNT(*) AS count FROM notification_deliveries`)?.count, 2);
    assert.equal(database.get(`SELECT COUNT(*) AS count FROM jobs WHERE kind = 'deliver_notification'`)?.count, 2);
    assert.equal(database.get(`SELECT MAX(priority) AS priority FROM jobs WHERE kind = 'deliver_notification'`)?.priority, 5);
    assert.equal(materializeNotificationDeliveries(database, baseConfig, now).created, 0);

    const ownerDelivery = database.get(`SELECT * FROM notification_deliveries WHERE person_id = 'delivery-owner'`);
    assert.ok(ownerDelivery);
    assert.equal(ownerDelivery.delivery_kind, 'immediate');
    assert.match(ownerDelivery.notification_key, /planfact:assignment:delivery-assignment:overdue/);
    const ownerJob = database.get(`SELECT * FROM jobs WHERE json_extract(payload_json, '$.deliveryId') = ?`, ownerDelivery.id);
    let sends = 0;
    await processNotificationDeliveryJob(database, ownerJob, null, baseConfig, {
      smtp: async ({ messageId }) => { sends += 1; return { accepted: true, messageId }; }
    });
    assert.equal(sends, 1);
    assert.equal(database.get('SELECT status FROM notification_deliveries WHERE id = ?', ownerDelivery.id).status, 'sent');
    await processNotificationDeliveryJob(database, ownerJob, null, baseConfig, {
      smtp: async () => { sends += 1; return { accepted: true }; }
    });
    assert.equal(sends, 1);

    setPersonalNotificationState(database, workspace.id, 'delivery-owner', ownerDelivery.notification_key, 'read', '2026-08-07T12:05:00.000Z');
    assert.equal(database.get('SELECT status FROM notification_deliveries WHERE id = ?', ownerDelivery.id).status, 'confirmed');
    assert.throws(
      () => retryNotificationDelivery(database, workspace.id, ownerDelivery.id, '2026-08-07T12:06:00.000Z'),
      /notification_delivery_not_retryable/
    );

    const managerDelivery = database.get(`SELECT * FROM notification_deliveries WHERE person_id = 'delivery-manager'`);
    const managerJob = database.get(`SELECT * FROM jobs WHERE json_extract(payload_json, '$.deliveryId') = ?`, managerDelivery.id);
    await assert.rejects(() => processNotificationDeliveryJob(database, { ...managerJob, attempts: 1 }, null, baseConfig, {
      smtp: async () => { throw new Error('mailbox_unavailable'); }
    }), /mailbox_unavailable/);
    const pendingDelivery = database.get('SELECT status, last_error FROM notification_deliveries WHERE id = ?', managerDelivery.id);
    assert.equal(pendingDelivery.status, 'created');
    assert.match(pendingDelivery.last_error, /mailbox_unavailable/);
    assert.throws(
      () => retryNotificationDelivery(database, workspace.id, managerDelivery.id, '2026-08-07T12:08:00.000Z'),
      /notification_delivery_not_retryable/
    );

    await assert.rejects(() => processNotificationDeliveryJob(database, {
      ...managerJob,
      attempts: managerJob.max_attempts
    }, null, baseConfig, {
      smtp: async () => { throw new Error('mailbox_unavailable'); }
    }), /mailbox_unavailable/);
    assert.equal(database.get('SELECT status FROM notification_deliveries WHERE id = ?', managerDelivery.id).status, 'error');
    database.run(`UPDATE jobs SET status = 'failed', locked_by = NULL, lease_until = NULL WHERE id = ?`, managerJob.id);
    const retried = retryNotificationDelivery(database, workspace.id, managerDelivery.id, '2026-08-07T12:10:00.000Z');
    assert.equal(retried.retry_sequence, 1);
    assert.equal(retried.status, 'created');
    assert.ok(database.get(`SELECT id FROM jobs WHERE idempotency_key = ?`, `notification-delivery:${managerDelivery.id}:r1`));

    const diagnostics = getDeliveryDiagnostics(database, workspace.id, baseConfig);
    assert.equal(diagnostics.enabled, true);
    assert.equal(diagnostics.channelsConfigured.smtp, true);
    assert.equal(diagnostics.profiles, 2);
  } finally {
    database.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('тихие часы откладывают доставку, ежедневная сводка идемпотентна', async () => {
  const { dir, database, workspace } = await fixture();
  try {
    saveDeliveryProfile(database, workspace.id, 'delivery-owner', {
      smtpEnabled: true, emailAddress: 'owner@example.test', immediateEnabled: false,
      dailyDigestEnabled: true, dailyDigestTime: '08:00', quietHoursEnabled: true,
      quietStart: '22:00', quietEnd: '07:00', timezone: 'Europe/Moscow'
    }, baseConfig);
    const now = new Date('2026-08-07T20:30:00.000Z');
    const first = materializeNotificationDeliveries(database, baseConfig, now);
    assert.equal(first.created, 1);
    const delivery = database.get(`SELECT * FROM notification_deliveries WHERE person_id = 'delivery-owner'`);
    assert.equal(delivery.delivery_kind, 'daily_digest');
    assert.match(delivery.notification_key, /^digest:daily:/);
    assert.ok(new Date(delivery.available_at).getTime() > now.getTime());
    assert.equal(materializeNotificationDeliveries(database, baseConfig, now).created, 0);
  } finally {
    database.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('SMTP-адаптер отправляет UTF-8 письмо через локальный relay без npm-зависимостей', async () => {
  let received = '';
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 test.local ESMTP\r\n');
    let buffer = '';
    let dataMode = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (dataMode) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end >= 0) {
          received += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          dataMode = false;
          socket.write('250 queued as 123\r\n');
        }
        return;
      }
      while (buffer.includes('\r\n')) {
        const index = buffer.indexOf('\r\n');
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (line.startsWith('EHLO')) socket.write('250-test.local\r\n250 AUTH PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) socket.write('235 authenticated\r\n');
        else if (line.startsWith('MAIL FROM')) socket.write('250 ok\r\n');
        else if (line.startsWith('RCPT TO')) socket.write('250 ok\r\n');
        else if (line === 'DATA') { dataMode = true; socket.write('354 end with dot\r\n'); break; }
        else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const result = await sendSmtpMessage({
      host: '127.0.0.1', port, secure: false, startTls: false,
      username: 'user', password: 'secret', from: 'kafedra@example.test',
      to: 'person@example.test', subject: 'Срок поручения', body: 'Подготовьте отчёт.',
      messageId: 'delivery-test@kafedra-planner', timeoutMs: 8000
    });
    assert.equal(result.accepted, true);
    assert.match(received, /Subject: =\?UTF-8\?B\?/);
    assert.match(received, /Подготовьте отчёт/);
    assert.match(received, /delivery-test@kafedra-planner/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('Telegram-адаптер не раскрывает токен в ошибке и принимает успешный ответ', async () => {
  const calls = [];
  const result = await sendTelegramMessage({
    botToken: 'secret-token', chatId: '42', subject: 'Срок', body: 'Проверьте задачу',
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 77 } }) };
    }
  });
  assert.equal(result.messageId, '77');
  assert.equal(calls[0].body.chat_id, '42');
  assert.match(calls[0].body.text, /Проверьте задачу/);

  await assert.rejects(() => sendTelegramMessage({
    botToken: 'secret-token', chatId: '42', subject: 'x', body: 'y',
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) })
  }), (error) => error.message === 'telegram_http_401' && !error.message.includes('secret-token'));
});
test('Правка прогресса не возобновляет скрытое напоминание, новый срок и просрочка дают новые этапы', async t => {
  const { dir, database: db, workspace: { id: ws } } = await fixture();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const personId = 'delivery-owner';
  const alerts = day => listPersonalNotifications(db, ws, { personId, now: new Date(day + 'T09:00:00Z') });
  const first = alerts('2026-08-06');
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].calendarItemId, 'delivery-calendar');
  const key = first.items[0].key;
  // Simulate a read state from the old format, before the first new sweep.
  setPersonalNotificationState(db, ws, personId, key + ':0:2026-08-01T12:00:00.000Z', 'read');
  assert.equal(alerts('2026-08-06').unread, 0);
  setPersonalNotificationState(db, ws, personId, key, 'dismiss');
  db.run(`INSERT INTO assignment_updates(id, assignment_id, actor_person_id, status, progress_percent, note, created_at)
    VALUES ('new-progress','delivery-assignment','delivery-owner','in_progress',60,'Черновик','2026-08-06T10:00:00Z')`);
  db.run("UPDATE calendar_items SET revision = 2 WHERE id = 'delivery-calendar'");
  assert.deepEqual(alerts('2026-08-07').items, []);
  db.run("UPDATE assignments SET due_date = '2026-08-08' WHERE id = 'delivery-assignment'");
  db.run("UPDATE calendar_items SET starts_at = '2026-08-08', revision = 3 WHERE id = 'delivery-calendar'");
  const today = alerts('2026-08-08');
  assert.equal(today.unread, 1);
  setPersonalNotificationState(db, ws, personId, today.items[0].key, 'dismiss');
  const late = alerts('2026-08-09');
  assert.equal(late.unread, 1);
  assert.notEqual(late.items[0].key, key);
  assert.equal(late.items[0].urgency, 'critical');
});

test('Вместо серии писем отправляется одна сводка с актуальным остатком, повтор не дублируется', async t => {
  const now = new Date('2026-08-07T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: now.getTime() });
  const { dir, database: db, workspace: { id: ws } } = await fixture();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  saveDeliveryProfile(db, ws, 'delivery-owner', {
    smtpEnabled: true, emailAddress: 'owner@example.test', immediateEnabled: true, quietHoursEnabled: false
  }, baseConfig);
  for (const number of [1, 2]) {
    db.run(`INSERT INTO periodic_tasks(id, workspace_id, owner_person_id, period_kind, period_key, title,
      due_date, created_at, updated_at) VALUES (?,?,'delivery-owner','semester','2026-1',?,'2026-08-02',?,?)`,
    'periodic-' + number, ws, 'Ведомость ' + number, now.toISOString(), now.toISOString());
  }
  const sweep = () => materializeNotificationDeliveries(db, baseConfig, now);
  assert.equal(sweep().created, 1);
  const delivery = db.get('SELECT * FROM notification_deliveries');
  assert.match(delivery.title, /3$/u);
  const job = db.get("SELECT * FROM jobs WHERE kind='deliver_notification'");
  db.run("UPDATE periodic_tasks SET status='completed' WHERE id='periodic-1'");
  db.run("UPDATE assignments SET updated_at = '2026-08-07T12:30:00Z'");
  assert.equal(sweep().created, 0);
  const sent = [];
  const smtp = async message => { sent.push(message); return { accepted: true }; };
  await processNotificationDeliveryJob(db, job, null, baseConfig, { smtp });
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /2$/u);
  assert.doesNotMatch(sent[0].body, /Ведомость 1/u);
  assert.match(sent[0].body, /Ведомость 2/u);
  assert.match(sent[0].body, /Подготовить отчёт/u);
  assert.equal(sweep().created, 0);
  await processNotificationDeliveryJob(db, job, null, baseConfig, { smtp });
  assert.equal(sent.length, 1);
  const keys = JSON.parse(delivery.notification_key.slice('group:'.length));
  const status = () => db.get('SELECT status FROM notification_deliveries').status;
  for (const key of keys) {
    assert.equal(status(), 'sent');
    setPersonalNotificationState(db, ws, 'delivery-owner', key, 'read');
  }
  assert.equal(status(), 'confirmed');
});

test('Повтор после сбоя попадает в тихие часы и переносится без расхода попытки или второго письма', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-07T18:59:50Z') });
  const { dir, database: db, workspace: { id: ws } } = await fixture();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  saveDeliveryProfile(db, ws, 'delivery-owner', {
    smtpEnabled: true, emailAddress: 'owner@example.test', timezone: 'Europe/Moscow',
    quietHoursEnabled: true, quietStart: '22:00', quietEnd: '07:00'
  }, baseConfig);
  assert.equal(materializeNotificationDeliveries(db, baseConfig).created, 1);
  const take = () => acquireJob(db, 'test-worker', 60);
  const first = take();
  const error = new Error('temporary_smtp_error');
  await assert.rejects(processNotificationDeliveryJob(db, first, null, baseConfig, {
    smtp: async () => { throw error; }
  }), /temporary_smtp_error/);
  failJob(db, first, error);
  t.mock.timers.tick(15_000);
  const retry = take();
  const sent = [];
  const dispatch = job => processNotificationDeliveryJob(db, job, null, baseConfig, {
    smtp: async message => { sent.push(message); return { accepted: true }; }
  });
  const deferred = await dispatch(retry);
  assert.equal(sent.length, 0);
  assert.equal(deferred.attempt_count, 1);
  assert.equal(deferred.available_at, '2026-08-08T04:00:05.000Z');
  await dispatch(retry);
  completeJob(db, retry.id);
  assert.equal(take(), null);
  assert.equal(materializeNotificationDeliveries(db, baseConfig).created, 0);
  t.mock.timers.tick(9 * 3600000);
  const morning = take();
  assert.equal(morning.max_attempts, first.max_attempts - 1);
  const delivered = await dispatch(morning);
  completeJob(db, morning.id);
  assert.equal(delivered.id, deferred.id);
  assert.equal(delivered.attempt_count, 2);
  assert.equal(sent.length, 1);
  assert.equal(take(), null);
});

test('После тихих часов закрытая задача не уходит ни отдельным письмом, ни в сводке', async t => {
  const now = new Date('2026-08-07T20:30:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: now.getTime() });
  const { dir, database: db, workspace: { id: ws } } = await fixture();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  for (const [id, immediate] of [['delivery-owner', true], ['delivery-manager', false]]) {
    saveDeliveryProfile(db, ws, id, {
      smtpEnabled: true, emailAddress: id + '@example.test', immediateEnabled: immediate,
      dailyDigestEnabled: !immediate, quietHoursEnabled: true, timezone: 'Europe/Moscow'
    }, baseConfig);
  }
  assert.equal(materializeNotificationDeliveries(db, baseConfig, now).created, 2);
  db.run("UPDATE assignments SET status='completed' WHERE id='delivery-assignment'");
  t.mock.timers.tick(9 * 3600000);
  for (const job of db.all("SELECT * FROM jobs WHERE kind='deliver_notification'")) {
    const result = await processNotificationDeliveryJob(db, job, null, baseConfig, { smtp: () => assert.fail('Устаревшая отправка') });
    assert.equal(result.status, 'skipped');
    completeJob(db, job.id);
  }
  const { counts } = getDeliveryDiagnostics(db, ws, baseConfig);
  assert.equal(counts.skipped, 2);
  assert.equal(counts.created + counts.error + counts.sent, 0);
});

test('Безадресное остаётся в общем календаре, выбранное время напоминания учитывается для исполнителя', async t => {
  const { dir, database: db, workspace: { id: ws } } = await fixture();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const now = new Date('2026-08-02T12:00:00Z');
  const alerts = personId => listPersonalNotifications(db, ws, { now, personId }).items;
  db.run("UPDATE assignments SET priority='normal'");
  db.run("UPDATE calendar_items SET reminder_minutes=4320");
  db.run(`INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title, starts_at, category, importance,
    status, item_kind, revision, created_at, updated_at)
    VALUES ('common',?,'manual','common','Общая запись','2026-08-01','education','normal','open','task',1,?,?)`,
  ws, now.toISOString(), now.toISOString());
  const owner = alerts('delivery-owner');
  assert.equal(owner.length, 1);
  assert.equal(owner[0].kind, 'reminder');
  assert.equal(owner[0].calendarItemId, 'delivery-calendar');
  assert.deepEqual(alerts('delivery-manager'), []);
  db.run("UPDATE assignments SET status='completed'");
  assert.deepEqual(alerts('delivery-owner'), []);
});

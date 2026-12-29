import { createHash } from 'node:crypto';
import { newId } from '../../core/src/ids.mjs';
import { invariant } from '../../core/src/errors.mjs';
import { addSearchFragment } from '../../storage/src/search.mjs';
import { createCalendarItem, updateCalendarItem } from '../../calendar/src/service.mjs';
import { addAssignmentProgress } from './service.mjs';
import { updatePeriodicTaskV2 } from './periodic-tasks.mjs';
import { transitionPeriodicTaskV2 } from './periodic-task-completion.mjs';
import { visibleAssignmentSql } from './visibility.mjs';

function digest(item) {
  return createHash('sha256').update(JSON.stringify(item)).digest('hex');
}

export function personalActor(db, auth) {
  const person = auth?.authenticated && auth.personId && db.get(`SELECT p.id, p.display_name FROM people p
    WHERE p.workspace_id = ? AND p.id = ? AND p.status = 'active'
      AND (? OR EXISTS (SELECT 1 FROM auth_accounts a WHERE a.id = ? AND a.workspace_id = p.workspace_id
        AND a.person_id = p.id AND a.is_active = 1 AND a.role = ?))`,
  auth.workspaceId, auth.personId, auth.enabled ? 0 : 1, auth.accountId ?? null, auth.role ?? null);
  invariant(person, 'personal_session_required', 'Войдите под своей учётной записью.', 403);
  return person;
}

function audit(db, auth, action, kind, id, details, now) {
  db.run(`INSERT INTO audit_log(id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, newId('audit'), auth.workspaceId, 'person:' + auth.personId,
  action, kind, id, JSON.stringify(details), now);
}

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
function normalize({ title, date, startTime, endTime }, kind) {
  invariant(typeof title === 'string' && title.trim() && title.trim().length <= 300,
    'personal_title_required', 'Укажите название длиной до 300 символов.');
  if (date || kind === 'event') {
    invariant(typeof date === 'string' && /^[1-9]\d{3}-\d\d-\d\d$/u.test(date)
      && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date,
    'personal_date_invalid', 'Укажите существующую дату.');
  }
  if (startTime || endTime) {
    invariant(kind === 'event' && typeof startTime === 'string' && timePattern.test(startTime)
      && (!endTime || (typeof endTime === 'string' && timePattern.test(endTime) && endTime > startTime)),
    'personal_time_invalid', 'Укажите время начала и более позднее время окончания в тот же день.');
  }
  return {
    title: title.trim(), date: date || null,
    startsAt: startTime ? date + 'T' + startTime : date || null,
    endsAt: endTime ? date + 'T' + endTime : null,
    allDay: !startTime
  };
}

function projectTask(db, ws, id, item, now) {
  // A task without a deadline still belongs on the board. Keep the same calendar
  // entry (and its history) when a date is removed and later restored.
  const task = db.get('SELECT status, completed_at FROM assignments WHERE id = ? AND workspace_id = ?', id, ws);
  const calendar = db.get(`SELECT id FROM calendar_items WHERE workspace_id = ?
    AND source_kind = 'assignment' AND source_id = ? AND origin_kind = 'personal_task'`, ws, id);
  if (calendar) {
    db.run(`UPDATE calendar_items SET title = ?, starts_at = COALESCE(?, starts_at), status = ?,
      completed_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
    item.title, item.date, item.date ? task.status : 'cancelled', task.completed_at, now, calendar.id);
  } else if (item.date) {
    db.run(`INSERT INTO calendar_items(id, workspace_id, source_kind, source_id, title,
      starts_at, category, status, item_kind, origin_kind, completed_at, created_at, updated_at)
      VALUES (?, ?, 'assignment', ?, ?, ?, 'everyday', ?, 'task', 'personal_task', ?, ?, ?)`,
    newId('cal'), ws, id, item.title, item.date, task.status, task.completed_at, now, now);
  }
  const indexed = "SELECT id FROM search_fragments WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?";
  db.run(`DELETE FROM search_fts WHERE fragment_id IN (${indexed})`, ws, id);
  db.run("DELETE FROM search_fragments WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?", ws, id);
  addSearchFragment(db, { workspaceId: ws, sourceKind: 'assignment', sourceId: id, title: item.title,
    content: item.title, locator: { kind: 'personal_task', provenance: 'manual' } });
}

export function createPersonalWork(db, auth, body, now = new Date().toISOString()) {
  const { kind, requestId } = body;
  invariant(['task', 'event'].includes(kind), 'personal_kind_invalid', 'Выберите задачу или событие.');
  invariant(typeof requestId === 'string' && requestId.trim() && requestId.length <= 128,
    'personal_request_required', 'Не удалось определить запрос. Повторите добавление.');
  const item = normalize(body, kind);
  const hash = digest([kind, item]);
  const ws = auth.workspaceId;
  return db.transaction(() => {
    const person = personalActor(db, auth);
    const previous = db.get(`SELECT * FROM personal_work_creations
      WHERE person_id = ? AND request_id = ?`, person.id, requestId);
    if (previous) {
      invariant(previous.request_hash === hash, 'personal_request_conflict',
        'Этот запрос уже сохранён с другими данными. Обновите список.', 409);
      return { id: previous.assignment_id || previous.calendar_item_id, repeated: true };
    }
    let id;
    const task = kind === 'task';
    if (task) {
      id = newId('assignment');
      db.run(`INSERT INTO assignments(id, workspace_id, title, instruction_text, due_date, report_required,
        evidence_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`, id, ws, item.title, item.title,
      item.date, JSON.stringify({ provenance: 'manual', createdBy: person.id }), now, now);
      db.run(`INSERT INTO assignment_executors(assignment_id, person_id, executor_raw, role, created_at)
        VALUES (?, ?, ?, 'executor', ?)`, id, person.id, person.display_name, now);
      projectTask(db, ws, id, item, now);
    } else {
      id = createCalendarItem(db, ws, item, now).id;
      db.run("UPDATE calendar_items SET source_kind = 'personal_event' WHERE id = ?", id);
    }
    db.run(`INSERT INTO personal_work_creations(person_id, request_id, request_hash,
      assignment_id, calendar_item_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    person.id, requestId, hash, task ? id : null, task ? null : id, now);
    audit(db, auth, 'personal_work.created', task ? 'assignment' : 'calendar_item', id,
      { kind, date: item.date, shared: ['title', 'time'] }, now);
    return { id };
  });
}

export function editPersonalTask(db, auth, id, body, now = new Date().toISOString()) {
  const item = normalize(body, 'task');
  const ws = auth.workspaceId;
  return db.transaction(() => {
    const person = personalActor(db, auth);
    const current = db.get(`SELECT a.title, a.due_date, a.updated_at FROM assignments a
      JOIN personal_work_creations pc ON pc.assignment_id = a.id
      JOIN assignment_executors ae ON ae.assignment_id = a.id AND ae.role = 'executor' AND ae.person_id = pc.person_id
      WHERE a.id = ? AND a.workspace_id = ? AND pc.person_id = ? AND a.status <> 'cancelled'
        AND ${visibleAssignmentSql}`, id, ws, person.id);
    invariant(current, 'personal_edit_forbidden', 'Можно изменить только свою задачу.', 403);
    if (current.title === item.title && current.due_date === item.date) return { id };
    invariant(current.updated_at === body.revision, 'personal_task_conflict', 'Задача изменилась. Обновите доску.', 409);
    db.run(`UPDATE assignments SET title = ?, instruction_text = ?, due_date = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?`, item.title, item.title, item.date, now, id, ws);
    projectTask(db, ws, id, item, now);
    audit(db, auth, 'personal_work.edited', 'assignment', id,
      { before: { title: current.title, date: current.due_date }, after: { title: item.title, date: item.date } }, now);
    return { id };
  });
}

export function transitionPersonalWork(db, auth, body, now = new Date().toISOString()) {
  const { kind, id, action, expectedStatus } = body;
  invariant(['assignment', 'periodic_task'].includes(kind) && typeof id === 'string'
    && ['start', 'complete', 'reopen'].includes(action) && typeof expectedStatus === 'string',
  'personal_action_invalid', 'Выберите задачу и действие на доске.');
  const target = { start: 'in_progress', complete: 'completed', reopen: 'open' }[action];
  const ws = auth.workspaceId;
  return db.transaction(() => {
    const person = personalActor(db, auth);
    const task = kind === 'assignment'
      ? db.get(`SELECT a.status FROM assignments a JOIN assignment_executors ae ON ae.assignment_id = a.id
          WHERE a.id = ? AND a.workspace_id = ? AND ae.person_id = ? AND ae.role IN ('executor','coexecutor')
          AND ${visibleAssignmentSql}`, id, ws, person.id)
      : db.get('SELECT status FROM periodic_tasks WHERE id = ? AND workspace_id = ? AND owner_person_id = ?', id, ws, person.id);
    invariant(task, 'personal_task_forbidden', 'Задача не назначена вам или больше недоступна.', 403);
    if (task.status === target) return { id, status: target };
    invariant(task.status === expectedStatus && task.status !== 'cancelled'
      && (action === 'reopen' ? task.status === 'completed' : task.status !== 'completed')
      && (action !== 'start' || ['open', 'rework', 'overdue'].includes(task.status)),
    'personal_status_conflict', 'Состояние задачи изменилось. Обновите доску.', 409);
    if (kind === 'assignment') {
      addAssignmentProgress(db, ws, id, { actorPersonId: person.id, status: target,
        progressPercent: action === 'complete' ? 100 : null }, now);
    } else if (action === 'start') {
      updatePeriodicTaskV2(db, ws, id, { status: target, reason: 'Взято в работу' }, { actorPersonId: person.id, now });
    } else {
      transitionPeriodicTaskV2(db, ws, id, action, { actorPersonId: person.id, now });
    }
    return { id, status: target };
  });
}

export function editPersonalEvent(db, auth, id, body, now = new Date().toISOString()) {
  return db.transaction(() => {
    const person = personalActor(db, auth);
    const current = db.get(`SELECT c.* FROM calendar_items c JOIN personal_work_creations pc ON pc.calendar_item_id = c.id
      WHERE c.workspace_id = ? AND c.id = ? AND c.source_kind = 'personal_event' AND pc.person_id = ?`,
    auth.workspaceId, id, person.id);
    invariant(current, 'personal_event_forbidden', 'Изменять событие может только его автор.', 403);
    invariant(current.revision === body.revision && current.status !== 'cancelled', 'personal_event_conflict',
      'Событие изменилось. Обновите календарь.', 409);
    const fields = {};
    if (body.status === 'cancelled') {
      fields.status = 'cancelled';
    } else {
      const starts = body.startsAt ?? current.starts_at;
      const ends = body.endsAt === undefined ? current.ends_at : body.endsAt;
      const valid = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2})?$/u;
      invariant(typeof starts === 'string' && valid.test(starts)
        && (!ends || (typeof ends === 'string' && ends.length === 16 && valid.test(ends)
          && starts.slice(0, 10) === ends.slice(0, 10))),
      'personal_event_time', 'Проверьте дату и время события.');
      const item = normalize({ title: body.title ?? current.title, date: starts.slice(0, 10),
        startTime: starts.slice(11), endTime: ends ? ends.slice(11) : '' }, 'event');
      Object.assign(fields, item);
    }
    const result = updateCalendarItem(db, auth.workspaceId, id, fields, now);
    invariant(result, 'personal_event_conflict', 'Обновите календарь и повторите действие.', 409);
    audit(db, auth, fields.status ? 'personal_event.cancelled' : 'personal_event.edited',
      'calendar_item', id, { revision: result.revision }, now);
    return result;
  });
}

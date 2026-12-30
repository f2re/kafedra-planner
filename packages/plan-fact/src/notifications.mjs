import { listNotifications } from '../../calendar/src/service.mjs';
import { listPlanFact } from './service.mjs';

const urgentDays = 3;
const escalationDays = 3;

// Earlier keys included progress and the timestamp of the most recent edit.
// Keep a read/dismiss decision when upgrading, without rewriting its history.
export function notificationStage(key) {
  return key.replace(/^(planfact:.+:(?:overdue|at_risk):\d{4}-\d{2}-\d{2}):.+$/u, '$1');
}

function states(database, workspaceId, personId) {
  const result = new Map();
  for (const row of database.all(`
    SELECT notification_key, read_at, dismissed_at FROM person_notification_states
    WHERE workspace_id = ? AND person_id = ?
  `, workspaceId, personId)) {
    const stage = notificationStage(row.notification_key);
    if (!result.get(stage)?.dismissed_at) result.set(stage, row);
  }
  return result;
}

function taskNotification(item, personId) {
  const { code, daysLeft } = item.risk;
  const owner = item.ownerPersonIds.includes(personId);
  const manager = !owner && item.managerPersonIds.includes(personId);
  if (!owner && !manager) return null;
  const direct = item.owners.some(row => row.manager_id === personId)
    || item.controllers.some(row => row.person_id === personId);
  const important = ['high', 'critical'].includes(item.priority);
  const overdue = code === 'overdue';
  const rework = code === 'rework';
  const today = daysLeft === 0;
  if (manager) {
    // The full tree remains available in Plan / Fact. Escalate only persistent delays.
    if (!direct && !(overdue && -daysLeft >= escalationDays)) return null;
    if (!overdue && !rework && !important) return null;
  }
  if (!overdue && !rework && !(today && owner)) {
    if (code !== 'at_risk' || daysLeft > (important ? urgentDays : 1) || item.priority === 'low') return null;
  }
  const stage = rework ? 'rework:' + item.progressRevision : overdue ? 'overdue' : today && owner ? 'today' : 'at_risk';
  const key = `planfact:${item.sourceKind}:${item.id}:${stage}:${item.dueDate || 'none'}`;
  const label = overdue ? (manager ? 'Просрочено у сотрудника' : 'Просрочено')
    : rework ? 'Требуется доработка' : today && owner ? 'Срок сегодня'
      : manager ? 'Риск срыва' : 'Нужно ускорить';
  const names = manager ? [...new Set(item.owners.map(row => row.display_name).filter(Boolean))] : [];
  const deadline = item.dueDate ? item.dueDate.slice(0, 10).split('-').reverse().join('.') : '';
  const body = [names.join(', '), deadline && 'Срок ' + deadline,
    overdue && item.risk.label, !overdue && daysLeft === 1 && 'Остался один день',
    item.progressPercent > 0 && `Готово ${item.progressPercent}%`].filter(Boolean).join(' · ');
  return {
    key, calendarItemId: null, sourceKind: item.sourceKind, sourceId: item.id,
    kind: manager ? 'manager_risk' : today ? 'today' : 'executor_risk',
    title: `${label}: ${item.title}`, body,
    notifyAt: item.dueDate || item.progressRevision,
    urgency: overdue ? 'critical' : 'high',
    audience: { personIds: [personId], role: manager ? 'manager' : 'executor' }
  };
}

function periodicActionNotifications(database, workspaceId, personId) {
  const rows = database.all(`
    SELECT pt.id, pt.title, pt.status, pt.owner_person_id, pt.manager_person_id, pt.updated_at,
      pe.id AS evidence_id, pe.review_status, pe.reviewed_at, pe.review_note
    FROM periodic_tasks pt
    LEFT JOIN periodic_task_evidence pe ON pe.id = (
      SELECT x.id FROM periodic_task_evidence x
      WHERE x.periodic_task_id = pt.id AND x.evidence_kind = 'report'
      ORDER BY x.created_at DESC, x.id DESC LIMIT 1
    )
    WHERE pt.workspace_id = ?
      AND (pt.owner_person_id = ? OR pt.manager_person_id = ?)
      AND pt.status IN ('submitted','rework')
    ORDER BY pt.updated_at DESC
  `, workspaceId, personId, personId);
  const result = [];
  for (const row of rows) {
    if (row.status === 'submitted' && row.manager_person_id === personId && row.review_status === 'pending') {
      const key = `periodic:${row.id}:manager-review:${row.evidence_id || row.updated_at}`;
      result.push({
        key,
        calendarItemId: null,
        sourceKind: 'periodic_task',
        sourceId: row.id,
        kind: 'manager_review',
        title: `Проверить отчёт: ${row.title}`,
        body: 'Сотрудник представил результат периодической задачи. Подтвердите его или верните на доработку.',
        notifyAt: row.updated_at,
        urgency: 'high',
        audience: { personIds: [personId], role: 'manager' }
      });
    }
    if (row.status === 'rework' && row.owner_person_id === personId && row.review_status === 'returned') {
      const key = `periodic:${row.id}:rework:${row.evidence_id || row.reviewed_at || row.updated_at}`;
      result.push({
        key,
        calendarItemId: null,
        sourceKind: 'periodic_task',
        sourceId: row.id,
        kind: 'rework',
        title: `Требуется доработка: ${row.title}`,
        body: row.review_note || 'Руководитель вернул отчёт. Уточните результат и приложите новую версию.',
        notifyAt: row.reviewed_at || row.updated_at,
        urgency: 'high',
        audience: { personIds: [personId], role: 'executor' }
      });
    }
  }
  return result;
}

function explicitReminder(database, workspaceId, item, personId) {
  // Automatic assignment projections use the seven-day default. Respect
  // other reminder times chosen in the calendar, only for a current executor.
  if (item.kind !== 'reminder') return false;
  const task = item.sourceKind === 'assignment'
    ? `SELECT a.due_date FROM assignments a JOIN assignment_executors ae ON ae.assignment_id = a.id
      WHERE a.workspace_id = ? AND a.id = ? AND ae.person_id = ? AND ae.role IN ('executor','coexecutor')
        AND a.status IN ('open','in_progress')`
    : `SELECT due_date FROM periodic_tasks WHERE workspace_id = ? AND id = ? AND owner_person_id = ?
        AND status IN ('open','in_progress')`;
  return Boolean(database.get(`SELECT 1 FROM calendar_items WHERE workspace_id = ? AND id = ?
    AND reminder_minutes <> 10080 AND substr(starts_at,1,10) = (${task})`,
  workspaceId, item.calendarItemId, workspaceId, item.sourceId, personId));
}

function calendarSource(database, workspaceId, item) {
  if (item.sourceId || !item.calendarItemId) return item;
  const row = database.get(`SELECT c.source_kind, c.source_id, link.assignment_id
    FROM calendar_items c LEFT JOIN plan_item_assignments link
      ON c.source_kind = 'plan_item' AND link.plan_item_id = c.source_id
    WHERE c.workspace_id = ? AND c.id = ?`, workspaceId, item.calendarItemId);
  return { ...item, sourceKind: row?.assignment_id ? 'assignment' : row?.source_kind,
    sourceId: row?.assignment_id || row?.source_id };
}

export function listPersonalNotifications(database, workspaceId, {
  personId,
  now = new Date(),
  limit = 100
} = {}) {
  if (!personId) return { items: [], unread: 0 };
  const person = database.get('SELECT * FROM people WHERE workspace_id = ? AND id = ? AND status = ?', workspaceId, personId, 'active');
  if (!person) return null;
  const stateMap = states(database, workspaceId, personId);
  const through = new Date(new Date(now).getTime() + urgentDays * 86400000).toISOString().slice(0, 10);
  const candidates = new Map();
  for (const scope of ['ownerPersonId', 'managerPersonId']) {
    const { items } = listPlanFact(database, workspaceId, {
      [scope]: personId, notificationThrough: through, limit: 2000
    }, now);
    for (const task of items) {
      const alert = taskNotification(task, personId);
      if (alert) candidates.set(task.sourceKind + ':' + task.id, alert);
    }
  }
  for (const action of periodicActionNotifications(database, workspaceId, personId)) {
    candidates.set(action.sourceKind + ':' + action.sourceId, action);
  }
  // Resolve duplicate projections before applying personal state. Otherwise hiding
  // the winning alert would immediately reveal a second copy from the calendar.
  for (const raw of listNotifications(database, workspaceId, { personId, now, limit: 2000 })) {
    const item = calendarSource(database, workspaceId, raw);
    const id = item.sourceKind + ':' + item.sourceId;
    if (['assignment', 'periodic_task'].includes(item.sourceKind)) {
      const alert = candidates.get(id);
      if (alert) {
        alert.calendarItemId = item.calendarItemId;
        if (item.kind === 'overdue' || item.kind === 'today' || item.kind === 'rework') {
          const previous = stateMap.get(item.key);
          if (previous && !stateMap.get(alert.key)?.dismissed_at) stateMap.set(alert.key, previous);
        }
      } else if (explicitReminder(database, workspaceId, item, personId)) {
        candidates.set(id, { ...item, audience: { personIds: [personId], role: 'executor' } });
      } else if (item.kind === 'manager_review' && item.audience.managerPersonIds.includes(personId)) {
        candidates.set(id, item);
      }
      continue;
    }
    // Untargeted calendar entries remain available in the department view.
    if (!item.audience?.personIds?.includes(personId)) continue;
    candidates.set(item.key, item);
  }
  const items = [...candidates.values()]
    .filter(item => !stateMap.get(item.key)?.dismissed_at)
    .map(item => ({ ...item, read: Boolean(stateMap.get(item.key)?.read_at) }))
    .sort((a, b) => Number(a.read) - Number(b.read)
      || ({ critical: 0, high: 1, normal: 2 }[a.urgency] ?? 3) - ({ critical: 0, high: 1, normal: 2 }[b.urgency] ?? 3)
      || String(a.notifyAt || '').localeCompare(String(b.notifyAt || '')))
    .slice(0, Math.min(500, Math.max(1, Number(limit || 100))));
  return { person, items, unread: items.filter((item) => !item.read).length };
}

export function setPersonalNotificationState(database, workspaceId, personId, notificationKey, action, now = new Date().toISOString()) {
  const person = database.get('SELECT id FROM people WHERE workspace_id = ? AND id = ?', workspaceId, personId);
  if (!person || !notificationKey) return false;
  const readAt = ['read', 'dismiss'].includes(action) ? now : null;
  const dismissedAt = action === 'dismiss' ? now : null;
  database.transaction(() => {
    database.run(`
      INSERT INTO person_notification_states(
        workspace_id, person_id, notification_key, read_at, dismissed_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, person_id, notification_key) DO UPDATE SET
        read_at = COALESCE(excluded.read_at, person_notification_states.read_at),
        dismissed_at = COALESCE(excluded.dismissed_at, person_notification_states.dismissed_at)
    `, workspaceId, personId, notificationKey, readAt, dismissedAt);
    if (readAt) {
      database.run(`
        UPDATE notification_deliveries
        SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?
        WHERE workspace_id = ? AND person_id = ? AND status IN ('sent', 'delivered')
          AND (notification_key = ? OR (
            notification_key LIKE 'group:%' AND NOT EXISTS (
              SELECT 1 FROM json_each(substr(notification_deliveries.notification_key, 7)) member
              LEFT JOIN person_notification_states state
                ON state.workspace_id = notification_deliveries.workspace_id
                AND state.person_id = notification_deliveries.person_id AND state.notification_key = member.value
              WHERE state.read_at IS NULL
            )
          ))
      `, now, now, workspaceId, personId, notificationKey);
    }
  });
  return true;
}

import { invariant } from '../../core/src/errors.mjs';
import { currentHierarchy } from '../../organization/src/hierarchy.mjs';
import { assignmentAccess, canReadCalendarItem, resolveObjectAccess } from '../../access-control/src/service.mjs';
import { resolvePlanAccess } from '../../plans/src/access.mjs';
import { personalActor } from './personal-work.mjs';
import { visibleAssignmentSql } from './visibility.mjs';

function source(db, auth, row, cache) {
  if (row.kind === 'periodic_task') {
    return { sourceKind: 'periodic_task', sourceTitle: 'Периодическая задача', sourceId: row.id };
  }
  if (row.personal) return { sourceKind: 'manual', sourceTitle: 'Своя задача', sourceId: null };
  if (row.plan_id) {
    const key = 'plan:' + row.plan_id;
    if (!cache.has(key)) {
      cache.set(key, resolvePlanAccess(db, auth.workspaceId, auth, row.plan_id).allowed);
    }
    return cache.get(key)
      ? { sourceKind: 'plan_item', sourceTitle: row.plan_title, sourceId: row.plan_item_id }
      : { sourceKind: 'plan_item', sourceTitle: 'Из плана', sourceId: null };
  }
  if (row.directive_id) {
    const key = 'directive:' + row.directive_id;
    if (!cache.has(key)) {
      cache.set(key, resolveObjectAccess(db, auth.workspaceId, auth, 'directive', row.directive_id).allowed);
    }
    return cache.get(key)
      ? { sourceKind: 'directive', sourceTitle: row.directive_title, sourceId: row.directive_id }
      : { sourceKind: 'directive', sourceTitle: 'Из распоряжения', sourceId: null };
  }
  return { sourceKind: 'assignment', sourceTitle: 'Поручение', sourceId: null };
}

// Team entries deliberately contain no links, source identifiers, raw text,
// attached evidence, notes or calendar revision data. A due date is a deadline,
// not a reservation for every day between issue and completion.
function teamItem(kind, title, status, startsAt, endsAt = null, allDay = true) {
  return { kind, title: title || 'Занят', status, startsAt, endsAt, allDay };
}

export function personalBoard(db, auth, month, { authMode = 'accounts' } = {}) {
  const { id: personId } = personalActor(db, auth);
  const ws = auth.workspaceId;
  invariant(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/u.test(month), 'personal_month_invalid', 'Выберите месяц.');
  const team = new Map(db.all(`SELECT p.id, p.display_name AS displayName FROM people p
    LEFT JOIN auth_accounts au ON au.person_id = p.id AND au.workspace_id = p.workspace_id
    WHERE p.workspace_id = ? AND p.status = 'active' AND (au.is_active = 1 OR (? AND au.id IS NULL))
    ORDER BY p.display_name, p.id`, ws, authMode === 'pin' ? 1 : 0).map(p => [p.id, { ...p, items: [] }]));

  const tasks = [];
  const events = [];
  const sources = new Map();
  const assignments = db.all(`SELECT DISTINCT ae.person_id, a.id, a.title, a.due_date, a.status,
      a.updated_at, a.direction, a.directive_id, d.title AS directive_title,
      p.id AS plan_id, p.title AS plan_title, pi.id AS plan_item_id,
      (pc.person_id = ae.person_id AND EXISTS (SELECT 1 FROM assignment_executors owner
        WHERE owner.assignment_id = a.id AND owner.person_id = ae.person_id AND owner.role = 'executor')) AS personal
    FROM assignments a JOIN assignment_executors ae ON ae.assignment_id = a.id
    LEFT JOIN personal_work_creations pc ON pc.assignment_id = a.id
    LEFT JOIN directives d ON d.id = a.directive_id AND d.workspace_id = a.workspace_id
    LEFT JOIN plan_item_assignments pia ON pia.assignment_id = a.id
    LEFT JOIN plan_items pi ON pi.id = pia.plan_item_id
    LEFT JOIN plans p ON p.id = pi.plan_id AND p.workspace_id = a.workspace_id
    WHERE a.workspace_id = ? AND ae.person_id IS NOT NULL AND ae.role IN ('executor','coexecutor')
      AND a.status <> 'cancelled' AND (ae.person_id = ? OR (a.status <> 'completed'
        AND (substr(a.due_date, 1, 7) = ? OR a.due_date IS NULL OR a.status = 'in_progress')))
      AND ${visibleAssignmentSql}`, ws, personId, month);
  const periodic = db.all(`SELECT owner_person_id AS person_id, id, title, due_date, status, updated_at, direction
    FROM periodic_tasks WHERE workspace_id = ? AND status <> 'cancelled'
      AND (owner_person_id = ? OR (status <> 'completed'
        AND (substr(due_date, 1, 7) = ? OR status = 'in_progress')))`, ws, personId, month);
  const readable = new Map();
  const hierarchy = auth.role === 'manager' ? currentHierarchy(db, ws) : null;
  function addTask(row, kind) {
    const own = row.person_id === personId;
    if (own) {
      tasks.push({ kind, id: row.id, title: row.title, status: row.status, dueDate: row.due_date,
        direction: row.direction, revision: row.updated_at, ...source(db, auth, { ...row, kind }, sources) });
    }
    const colleague = team.get(row.person_id);
    if (!colleague || row.status === 'completed' || (row.due_date && row.due_date.slice(0, 7) !== month
      && row.status !== 'in_progress')) return;
    const key = kind + ':' + row.id;
    if (!row.personal && !readable.has(key)) {
      readable.set(key, own || auth.role === 'admin' || (kind === 'assignment'
        ? assignmentAccess(db, ws, auth, row.id, 'read', hierarchy).allowed
        : canReadCalendarItem(db, ws, auth, { source_kind: kind, source_id: row.id })));
    }
    colleague.items.push(teamItem(kind, row.personal || readable.get(key) ? row.title : null, row.status, row.due_date));
  }
  for (const row of assignments) addTask(row, 'assignment');
  for (const row of periodic) addTask(row, 'periodic_task');
  for (const row of db.all(`SELECT c.id, pc.person_id, c.title, c.starts_at, c.ends_at, c.all_day, c.status, c.revision
      FROM calendar_items c JOIN personal_work_creations pc ON pc.calendar_item_id = c.id
      WHERE c.workspace_id = ? AND c.source_kind = 'personal_event' AND c.status <> 'cancelled'
        AND c.starts_at >= ? AND c.starts_at < date(?, '+1 month') ORDER BY c.starts_at, c.id`,
  ws, month + '-01', month + '-01')) {
    const item = teamItem('event', row.title, row.status, row.starts_at, row.ends_at, Boolean(row.all_day));
    if (row.person_id === personId) events.push({ ...item, id: row.id, revision: row.revision });
    team.get(row.person_id)?.items.push(item);
  }
  tasks.sort((a, b) => (a.dueDate || 'z').localeCompare(b.dueDate || 'z') || a.title.localeCompare(b.title, 'ru'));
  for (const member of team.values()) {
    member.items.sort((a, b) => (a.startsAt || 'z').localeCompare(b.startsAt || 'z'));
  }
  return { personId, role: auth.role, month, tasks, events, team: [...team.values()] };
}

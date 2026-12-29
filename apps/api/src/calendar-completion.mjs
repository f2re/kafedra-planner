import { AppError } from '../../../packages/core/src/errors.mjs';
import { assertAssignmentAccess } from '../../../packages/access-control/src/service.mjs';
import { assertPlanItemAccess } from '../../../packages/plans/src/access.mjs';
import { getCalendarItem } from '../../../packages/calendar/src/service.mjs';
import { addAssignmentProgress } from '../../../packages/work-management/src/service.mjs';
import { visibleSourceSql } from '../../../packages/work-management/src/visibility.mjs';
import { getPeriodicTaskV2 } from '../../../packages/work-management/src/periodic-tasks.mjs';
import { transitionPeriodicTaskV2 } from '../../../packages/work-management/src/periodic-task-completion.mjs';
import { canTransitionPeriodicTask, transitionError } from './periodic-task-completion-router.mjs';

function transitionAssignment(db, ws, context, assignmentId, status) {
  assertAssignmentAccess(db, ws, context, assignmentId, 'edit');
  const assignment = db.get('SELECT status FROM assignments WHERE id = ? AND workspace_id = ?', assignmentId, ws);
  if (assignment.status === status) return;
  if (assignment.status === 'cancelled' || (status === 'open' && assignment.status !== 'completed')) {
    throw new AppError('calendar_assignment_state', 'Состояние поручения изменилось. Обновите календарь.', 409);
  }
  addAssignmentProgress(db, ws, assignmentId, {
    actorPersonId: context?.personId || null, status, progressPercent: status === 'completed' ? 100 : null
  });
}

// Return null only for calendar-owned status changes. A linked change must be
// accepted by its domain and reflected in the same projection before commit.
export function transitionCalendarProjection(db, ws, context, id, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('calendar_change_invalid', 'Проверьте данные записи.', 400);
  if (!Object.hasOwn(body, 'status')) {
    if (db.get("SELECT 1 FROM calendar_items WHERE id = ? AND workspace_id = ? AND origin_kind = 'personal_task'", id, ws)) {
      throw new AppError('personal_task_projection', 'Измените задачу на доске «Моя работа».', 409);
    }
    return null;
  }
  return db.transaction(() => {
    const item = db.get('SELECT * FROM calendar_items WHERE workspace_id = ? AND id = ?', ws, id);
    if (!item || !['assignment', 'periodic_task', 'periodic_task_plan', 'plan_item'].includes(item.source_kind)) return null;
    if (item.source_kind === 'plan_item') assertPlanItemAccess(db, ws, context, item.source_id, 'edit');
    if (item.item_kind !== 'task' || item.source_kind === 'periodic_task_plan'
        || !['completed', 'open'].includes(body.status)
        || Object.keys(body).some(key => !['status', 'action'].includes(key))) {
      throw new AppError('calendar_task_status_invalid', 'Изменяйте состояние задачи отдельно от её реквизитов.', 400);
    }
    if (item.status === 'cancelled' || !db.get(`SELECT 1 FROM calendar_items r WHERE r.id = ? AND ${visibleSourceSql}`, id)) {
      throw new AppError('calendar_task_inactive', 'Сначала верните исходную запись в работу.', 409);
    }
    if (item.source_kind === 'periodic_task') {
      const task = getPeriodicTaskV2(db, ws, item.source_id);
      if (!task) throw new AppError('periodic_task_not_found', 'Периодическая задача не найдена.', 404);
      if (!canTransitionPeriodicTask(db, ws, context, task)) {
        throw new AppError('periodic_task_transition_forbidden', 'Нет доступа к изменению этой задачи.', 403);
      }
      if (task.status !== body.status) {
        try {
          transitionPeriodicTaskV2(db, ws, task.id, body.status === 'completed' ? 'complete' : 'reopen', {
            actorPersonId: context?.personId || null
          });
        } catch (error) { throw transitionError(error); }
      }
    } else {
      const assignmentId = item.source_kind === 'assignment' ? item.source_id
        : db.get('SELECT assignment_id FROM plan_item_assignments WHERE plan_item_id = ?', item.source_id)?.assignment_id;
      if (!assignmentId) throw new AppError('calendar_plan_assignment_required',
        'У пункта нет поручения. Назначьте исполнителя в плане.', 409);
      transitionAssignment(db, ws, context, assignmentId, body.status);
    }
    const updated = getCalendarItem(db, ws, id);
    if (updated?.status !== body.status) {
      throw new AppError('calendar_task_conflict', 'Состояния расходятся. Проверьте исходную задачу.', 409);
    }
    return updated;
  });
}

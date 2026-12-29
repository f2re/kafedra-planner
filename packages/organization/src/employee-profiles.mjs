import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { createPerson, normalizePersonName } from '../../work-management/src/service.mjs';
import { createPersonAppointment, resolvePersonAppointment, updatePersonAppointment } from './appointments.mjs';
import { reportingEdgesSql } from './hierarchy.mjs';
import { audit, fail, getPerson, previousDay, today } from './shared.mjs';
import { createOrganizationPosition, listOrganizationPositions } from './units.mjs';

export const workDirections = [
  { code: 'science', title: 'Наука' },
  { code: 'education', title: 'Образование' },
  { code: 'personnel', title: 'Кадры' },
  { code: 'safety', title: 'Безопасность' },
  { code: 'finance', title: 'Финансы' },
  { code: 'digital', title: 'Цифровизация' },
  { code: 'organizational', title: 'Организация' },
  { code: 'everyday', title: 'Повседневная работа' }
];

function profiles(database, workspaceId, accounts, personId = null) {
  return database.all(`
    WITH edges AS (${reportingEdgesSql})
    SELECT p.id, p.display_name, p.updated_at, e.manager_id, a.role, a.is_active,
      (SELECT json_group_array(s.direction ORDER BY s.direction)
       FROM person_specializations s WHERE s.person_id = p.id) AS directions
    FROM people p
    LEFT JOIN edges e ON e.person_id = p.id AND date('now') BETWEEN e.valid_from AND e.valid_to
    LEFT JOIN auth_accounts a ON a.workspace_id = p.workspace_id AND a.person_id = p.id
    WHERE p.workspace_id = ? AND p.status = 'active' AND (? IS NULL OR p.id = ?)
    ORDER BY p.display_name
  `, workspaceId, workspaceId, workspaceId, personId, personId).map(row => ({
    personId: row.id,
    displayName: row.display_name,
    managerPersonId: row.manager_id,
    canManage: !accounts || (Boolean(row.is_active) && ['admin', 'manager'].includes(row.role)),
    directions: JSON.parse(row.directions),
    revision: createHash('sha256').update(JSON.stringify(row)).digest('hex')
  }));
}

export function listEmployeeProfiles(database, workspaceId, accounts) {
  return { items: profiles(database, workspaceId, accounts), directions: workDirections };
}

function legacyPosition(database, workspaceId, position, actor, now) {
  if (!position?.trim()) return null;
  const normalized = name => name.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('ru-RU');
  const found = listOrganizationPositions(database, workspaceId, { includeInactive: true })
    .find(item => normalized(item.name) === normalized(position));
  return found?.id || createOrganizationPosition(database, workspaceId, { name: position }, actor, now).id;
}

function setManager(database, workspaceId, personId, managerPersonId, { accounts, actor, now }) {
  if (managerPersonId === personId) fail('organization_manager_self');
  if (managerPersonId && !profiles(database, workspaceId, accounts, managerPersonId)[0]?.canManage) {
    fail('organization_manager_not_found');
  }
  const date = today();
  const current = resolvePersonAppointment(database, workspaceId, personId, date);
  const reason = 'Изменение подчинённости в профиле сотрудника';
  if (current?.valid_from === date) {
    updatePersonAppointment(database, workspaceId, current.id, { managerPersonId, reason }, actor, now);
    return;
  }
  const person = getPerson(database, workspaceId, personId);
  const unit = current || database.get(`
    SELECT id AS unit_id, valid_to FROM organizational_units WHERE workspace_id = ? AND code = 'ROOT'
  `, workspaceId);
  if (!unit) fail('organization_unit_not_found');
  const next = database.get(`
    SELECT min(valid_from) AS start FROM person_appointments
    WHERE workspace_id = ? AND person_id = ? AND appointment_kind = 'primary' AND valid_from > ?
  `, workspaceId, personId, date);
  const validTo = [unit.valid_to, next.start && previousDay(next.start)].filter(Boolean).sort()[0] || null;
  // Preserve the unit, position and scheduled transfers. The earlier appointment
  // retains its document and history; today's reporting line is a manual fact.
  createPersonAppointment(database, workspaceId, personId, {
    unitId: unit.unit_id,
    positionId: current ? current.position_id : legacyPosition(database, workspaceId, person.position, actor, now),
    managerPersonId, validFrom: date, validTo, reason
  }, actor, now);
}

export function saveEmployeeProfile(database, workspaceId, personId, input, { accounts, actor }) {
  if (!Array.isArray(input?.directions)
      || input.directions.some(code => !workDirections.some(item => item.code === code))
      || !(input.managerPersonId === null || (typeof input.managerPersonId === 'string' && input.managerPersonId))) {
    throw new AppError('employee_profile_invalid', 'Проверьте руководителя и выбранные специализации.', 400);
  }
  const directions = [...new Set(input.directions)].sort();
  const managerPersonId = input.managerPersonId;
  return database.transaction(() => {
    const before = profiles(database, workspaceId, accounts, personId)[0];
    if (!before) fail('organization_person_not_found');
    if (before.managerPersonId === managerPersonId && JSON.stringify(before.directions) === JSON.stringify(directions)) {
      return before;
    }
    if (input.revision !== before.revision) {
      throw new AppError('employee_profile_stale', 'Профиль уже меняли. Загрузите актуальные данные и проверьте выбор.', 409);
    }
    const now = new Date().toISOString();
    if (managerPersonId !== before.managerPersonId) {
      setManager(database, workspaceId, personId, managerPersonId, { accounts, actor, now });
    }
    for (const code of before.directions) {
      if (!directions.includes(code)) {
        database.run('DELETE FROM person_specializations WHERE person_id = ? AND direction = ?', personId, code);
      }
    }
    for (const code of directions) {
      if (!before.directions.includes(code)) {
        database.run('INSERT INTO person_specializations(person_id, direction, created_at) VALUES (?, ?, ?)', personId, code, now);
      }
    }
    audit(database, workspaceId, actor, 'organization.profile_updated', 'person', personId, {
      previous: { managerPersonId: before.managerPersonId, directions: before.directions },
      next: { managerPersonId, directions }
    }, now);
    return profiles(database, workspaceId, accounts, personId)[0];
  });
}

// Legacy callers can supply the initial manager. Never let a same-name upsert
// rewrite an employee's reporting line outside the versioned profile editor.
export function registerEmployee(database, workspaceId, input, { accounts, actor }) {
  return database.transaction(() => {
    const previous = database.get('SELECT id FROM people WHERE workspace_id = ? AND normalized_name = ?',
      workspaceId, normalizePersonName(input?.displayName));
    if (previous && (input.createOnly || input.managerId)) {
      throw new AppError('employee_exists', 'Такой сотрудник уже есть. Выберите его в списке.', 409);
    }
    const now = new Date().toISOString();
    const person = createPerson(database, workspaceId, { ...input, managerId: null }, now);
    if (input?.managerId) {
      if (typeof input.managerId !== 'string') fail('organization_manager_not_found');
      setManager(database, workspaceId, person.id, input.managerId, { accounts, actor, now });
    }
    audit(database, workspaceId, actor, previous ? 'organization.person_updated' : 'organization.person_created',
      'person', person.id, { managerPersonId: input?.managerId || null }, now);
    return getPerson(database, workspaceId, person.id);
  });
}

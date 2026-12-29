// Only people without any primary appointment use the legacy manager. A null
// manager or a gap between dated appointments must not grant the old manager access.
export const reportingEdgesSql = `
  SELECT person_id, id AS appointment_id, manager_person_id AS manager_id, valid_from, COALESCE(valid_to, '9999-12-31') AS valid_to
  FROM person_appointments WHERE workspace_id = ? AND appointment_kind = 'primary'
  UNION ALL
  SELECT p.id, NULL, p.manager_id, '0000-01-01', '9999-12-31'
  FROM people p WHERE p.workspace_id = ? AND NOT EXISTS (
    SELECT 1 FROM person_appointments pa
    WHERE pa.workspace_id = p.workspace_id AND pa.person_id = p.id AND pa.appointment_kind = 'primary'
  )`;

export function reportingManagerOn(database, workspaceId, personId, date = null) {
  return database.get(`
    WITH edges AS (${reportingEdgesSql})
    SELECT manager.id, e.appointment_id FROM edges e
    JOIN people p ON p.id = e.person_id AND p.workspace_id = ? AND p.status = 'active'
    JOIN people manager ON manager.id = e.manager_id AND manager.workspace_id = p.workspace_id
      AND manager.status = 'active' AND manager.id <> p.id
    LEFT JOIN auth_accounts a ON a.workspace_id = p.workspace_id AND a.person_id = manager.id
    WHERE p.id = ? AND coalesce(?, date('now')) BETWEEN e.valid_from AND e.valid_to
      AND (a.id IS NULL OR (a.is_active = 1 AND a.role IN ('manager','admin')))
  `, workspaceId, workspaceId, workspaceId, personId, date);
}

export function wouldCreateCycle(database, workspaceId, personId, managerId, from, to) {
  // Carry the intersection of effective dates through each link. This also
  // catches a cycle which starts when an already scheduled transfer takes effect.
  return Boolean(database.get(`
    WITH RECURSIVE edges AS (${reportingEdgesSql}),
    ancestors(id, starts, ends) AS (
      SELECT ?, ?, COALESCE(?, '9999-12-31')
      UNION
      SELECT e.manager_id, max(a.starts, e.valid_from), min(a.ends, e.valid_to)
      FROM ancestors a JOIN edges e ON e.person_id = a.id
      WHERE e.manager_id IS NOT NULL AND e.valid_from <= a.ends AND e.valid_to >= a.starts
    )
    SELECT 1 FROM ancestors WHERE id = ? LIMIT 1
  `, workspaceId, workspaceId, managerId, from, to, personId));
}

// Read once per report or reminder batch. An assigned controller remains a
// separate, explicit responsibility; it does not come from this lookup.
export function currentHierarchy(database, workspaceId) {
  const schema = database.getSchemaVersion();
  const dated = schema >= 20;
  const rows = database.all(`
    ${dated ? 'WITH edges AS (' + reportingEdgesSql + ')' : ''}
    SELECT p.id, p.display_name, p.email, p.position,
      ${dated ? 'e' : 'p'}.manager_id,
      ${schema >= 10 ? "a.id IS NULL OR (a.is_active = 1 AND a.role IN ('manager','admin'))" : '1'} AS eligible
    FROM people p
    ${dated ? "LEFT JOIN edges e ON e.person_id = p.id AND date('now') BETWEEN e.valid_from AND e.valid_to" : ''}
    ${schema >= 10 ? 'LEFT JOIN auth_accounts a ON a.workspace_id = p.workspace_id AND a.person_id = p.id' : ''}
    WHERE p.workspace_id = ? AND p.status = 'active'
    ORDER BY p.display_name
  `, ...(dated ? [workspaceId, workspaceId, workspaceId] : [workspaceId]));
  const people = new Map(rows.map(row => [row.id, row]));

  function managerIds(personId) {
    const ids = [];
    const seen = new Set([personId]);
    for (let next = people.get(personId)?.manager_id; next && !seen.has(next) && seen.size <= 32;) {
      seen.add(next);
      const manager = people.get(next);
      if (manager?.eligible) ids.push(manager.id);
      next = manager?.manager_id;
    }
    return ids;
  }

  function subordinates(managerId) {
    if (!people.get(managerId)?.eligible) return [];
    const children = Map.groupBy(rows, row => row.manager_id);
    const seen = new Set([managerId]);
    const result = [];
    let level = [managerId];
    for (let depth = 1; depth <= 32 && level.length; depth++) {
      const next = level.flatMap(id => children.get(id) || []);
      next.sort((a, b) => a.display_name.localeCompare(b.display_name, 'ru'));
      level = [];
      for (const { id, display_name, email, position, manager_id } of next) {
        if (seen.has(id)) continue;
        seen.add(id);
        result.push({ id, display_name, email, position, manager_id, depth });
        level.push(id);
      }
    }
    return result;
  }
  return { managerIds, subordinates, manager: personId => people.get(people.get(personId)?.manager_id) };
}

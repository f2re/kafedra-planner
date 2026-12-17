import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { parseJson } from '../../core/src/json.mjs';

export const MEMORY_CATEGORIES = Object.freeze([
  'identity',
  'direction',
  'activity',
  'rule',
  'terminology',
  'correction'
]);

export const MEMORY_ORIGINS = Object.freeze(['auto', 'admin']);
export const MEMORY_STATUSES = Object.freeze(['active', 'muted', 'archived']);

export const DIRECTION_LABELS = Object.freeze({
  education: 'Учебная и методическая работа',
  methodological: 'Методическая работа',
  teaching: 'Учебный процесс',
  science: 'Научная деятельность',
  organizational: 'Организационная работа',
  everyday: 'Текущая и хозяйственная деятельность'
});

const CATEGORY_LABELS = Object.freeze({
  identity: 'Идентификация',
  direction: 'Направление',
  activity: 'Активность',
  rule: 'Правило',
  terminology: 'Термин',
  correction: 'Коррекция'
});

const TASK_AFFINITY = Object.freeze({
  'plan-extract-v1': { direction: 35, activity: 25, rule: 25, correction: 25, terminology: 20, identity: 15 },
  'plan-department-selection-v1': { direction: 35, activity: 30, rule: 30, correction: 30, identity: 20, terminology: 15 },
  'plan-selection': { direction: 35, activity: 30, rule: 30, correction: 30, identity: 20, terminology: 15 },
  'plan-relevance': { direction: 35, activity: 30, rule: 30, correction: 30, identity: 20, terminology: 15 },
  'table-extract': { direction: 25, activity: 20, rule: 25, correction: 25, terminology: 20, identity: 15 },
  'directive-v3': { direction: 30, activity: 30, rule: 30, correction: 30, identity: 20, terminology: 15 },
  'directive-point': { direction: 30, activity: 30, rule: 30, correction: 30, identity: 20, terminology: 15 },
  'protocol-extract-v1': { activity: 30, rule: 25, terminology: 25, direction: 20, correction: 25, identity: 20 },
  'protocol-analysis': { activity: 30, rule: 25, terminology: 25, direction: 20, correction: 25, identity: 20 },
  'suggest-agenda': { activity: 35, direction: 30, rule: 25, correction: 20, identity: 20, terminology: 15 },
  'template-analyze': { terminology: 30, rule: 25, activity: 20, correction: 20, identity: 15, direction: 15 },
  'template-structure-analyze-v1': { terminology: 30, rule: 25, activity: 20, correction: 20, identity: 15, direction: 15 },
  'compliance-check': { rule: 35, correction: 30, activity: 20, terminology: 20, identity: 15, direction: 15 },
  'gap-repair': { rule: 30, correction: 25, terminology: 25, activity: 20, identity: 20, direction: 15 },
  'field-extract': { terminology: 25, rule: 25, correction: 25, identity: 20, activity: 15, direction: 10 },
  'document-extract-v1': { terminology: 30, correction: 25, rule: 25, identity: 20, direction: 15, activity: 15 },
  'ocr-corrections': { terminology: 35, correction: 35, identity: 20, rule: 15, activity: 10, direction: 10 },
  'academic-layout': { activity: 30, terminology: 30, correction: 25, rule: 20, direction: 20, identity: 15 },
  'search-expand': { terminology: 35, direction: 30, activity: 25, identity: 20, rule: 15, correction: 15 },
  'search-evidence': { terminology: 30, rule: 30, direction: 25, activity: 25, correction: 20, identity: 15 },
  'search-refine': { terminology: 35, direction: 30, activity: 25, identity: 20, rule: 15, correction: 15 },
  'archive-query': { terminology: 25, activity: 30, direction: 25, rule: 25, correction: 20, identity: 20 },
  'report-synthesis': { direction: 35, activity: 35, rule: 25, terminology: 20, identity: 20, correction: 20 },
  'formula-calc': { terminology: 25, rule: 20, correction: 20, activity: 10, direction: 10, identity: 10 },
  'plugin-draft-v1': { rule: 30, terminology: 25, direction: 20, identity: 20, correction: 20, activity: 15 },
  'plugin-run': { rule: 30, terminology: 25, correction: 25, direction: 20, identity: 15, activity: 15 },
  chat: { identity: 25, rule: 30, direction: 25, terminology: 20, correction: 25, activity: 20 }
});

const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');

function directionLabel(key) {
  return DIRECTION_LABELS[key] || key || 'Общее направление';
}

function cleanText(value, maxLength = 4000) {
  return String(value ?? '').replace(/\r\n/gu, '\n').trim().slice(0, maxLength);
}

function cleanSingleLine(value, maxLength = 240) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, maxLength);
}

function normalizeDirections(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item === 'string') {
      const label = cleanSingleLine(item, 160);
      if (!label) continue;
      const key = label.toLocaleLowerCase('ru-RU');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, label, summary: '', count: 0 });
    } else if (item && typeof item === 'object') {
      const key = cleanSingleLine(item.key || item.label || '', 80);
      const label = cleanSingleLine(item.label || directionLabel(key), 160);
      if (!key && !label) continue;
      const normKey = (key || label).toLocaleLowerCase('ru-RU');
      if (seen.has(normKey)) continue;
      seen.add(normKey);
      out.push({
        key: key || normKey,
        label: label || key,
        summary: cleanSingleLine(item.summary || '', 400),
        count: Number.isFinite(Number(item.count)) ? Number(item.count) : 0
      });
    }
  }
  return out.slice(0, 32);
}

function normalizeTerminology(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item === 'string') {
      const term = cleanSingleLine(item, 120);
      if (!term) continue;
      const key = term.toLocaleLowerCase('ru-RU');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ term, meaning: '' });
    } else if (item && typeof item === 'object') {
      const term = cleanSingleLine(item.term || item.name || '', 120);
      const meaning = cleanSingleLine(item.meaning || item.description || '', 400);
      if (!term) continue;
      const key = term.toLocaleLowerCase('ru-RU');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ term, meaning });
    }
  }
  return out.slice(0, 64);
}

function formatProfileRow(row, workspace = null) {
  if (!row) {
    return {
      workspaceId: workspace?.id || '',
      projectName: workspace?.name || '',
      projectCode: workspace?.code || '',
      missionSummary: '',
      directions: [],
      terminology: [],
      agentDirectives: '',
      autoSummary: {},
      autoSyncEnabled: true,
      identityLocked: false,
      revision: 0,
      lastSyncedAt: null,
      updatedByPersonId: null,
      updatedAt: workspace?.created_at || null
    };
  }
  return {
    workspaceId: row.workspace_id,
    projectName: row.project_name || '',
    projectCode: row.project_code || '',
    missionSummary: row.mission_summary || '',
    directions: normalizeDirections(parseJson(row.directions_json, [])),
    terminology: normalizeTerminology(parseJson(row.terminology_json, [])),
    agentDirectives: row.agent_directives || '',
    autoSummary: parseJson(row.auto_summary_json, {}) || {},
    autoSyncEnabled: Boolean(row.auto_sync_enabled),
    identityLocked: Boolean(row.identity_locked),
    revision: Number(row.revision || 0),
    lastSyncedAt: row.last_synced_at || null,
    updatedByPersonId: row.updated_by_person_id || null,
    updatedAt: row.updated_at
  };
}

function formatEntryRow(row) {
  const evidence = parseJson(row.evidence_json, {}) || {};
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    category: row.category,
    directionKey: row.direction_key || '',
    title: row.title,
    content: row.content,
    origin: row.origin,
    pinned: Boolean(row.pinned),
    status: row.status,
    confidence: Number(row.confidence ?? 1),
    evidence,
    hasAutoSnapshot: Boolean(evidence?.autoExtracted),
    sourceFingerprint: row.source_fingerprint || '',
    revision: Number(row.revision || 0),
    createdByPersonId: row.created_by_person_id || null,
    updatedByPersonId: row.updated_by_person_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function computeMemoryHash(profile, entries) {
  const activeEntries = (entries || [])
    .filter((entry) => entry.status === 'active')
    .map((entry) => ({
      id: entry.id,
      category: entry.category,
      directionKey: entry.directionKey,
      title: entry.title,
      content: entry.content,
      origin: entry.origin,
      pinned: entry.pinned,
      revision: entry.revision
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return sha256(JSON.stringify({
    projectName: profile.projectName,
    projectCode: profile.projectCode,
    missionSummary: profile.missionSummary,
    directions: profile.directions,
    terminology: profile.terminology,
    agentDirectives: profile.agentDirectives,
    revision: profile.revision,
    entries: activeEntries
  }));
}

function ensureWorkspace(database, workspaceId) {
  const workspace = database.get('SELECT id, code, name, created_at FROM workspaces WHERE id = ?', workspaceId);
  if (!workspace) {
    throw new AppError('workspace_not_found', 'Рабочее пространство не найдено.', 404);
  }
  return workspace;
}

function ensureProfileRow(database, workspace, now = new Date().toISOString()) {
  let row = database.get('SELECT * FROM project_memory_profiles WHERE workspace_id = ?', workspace.id);
  if (!row) {
    database.run(`
      INSERT INTO project_memory_profiles(
        workspace_id, project_name, project_code, mission_summary,
        directions_json, terminology_json, agent_directives, auto_summary_json,
        auto_sync_enabled, identity_locked, revision, last_synced_at, updated_by_person_id, updated_at
      ) VALUES (?, ?, ?, '', '[]', '[]', '', '{}', 1, 0, 0, NULL, NULL, ?)
    `, workspace.id, workspace.name || '', workspace.code || '', now);
    row = database.get('SELECT * FROM project_memory_profiles WHERE workspace_id = ?', workspace.id);
  }
  return row;
}

function recordAudit(database, workspaceId, actorPersonId, action, subjectKind, subjectId, details, now) {
  database.run(`
    INSERT INTO audit_log(id, workspace_id, actor, action, subject_kind, subject_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, newId('audit'), workspaceId, actorPersonId || 'system', action, subjectKind, subjectId, JSON.stringify(details ?? {}), now);
}

function safeAll(database, sql, ...params) {
  try {
    return database.all(sql, ...params);
  } catch {
    return [];
  }
}

function safeGet(database, sql, ...params) {
  try {
    return database.get(sql, ...params);
  } catch {
    return null;
  }
}

function collectActivitySnapshot(database, workspace) {
  const wsId = workspace.id;

  // 1. Organizational units & staff
  const units = safeAll(database, `
    SELECT id, unit_kind, code, name, short_name
    FROM organizational_units
    WHERE workspace_id = ? AND status = 'active'
    ORDER BY CASE unit_kind WHEN 'department' THEN 0 WHEN 'organization' THEN 1 ELSE 2 END, name
  `, wsId);
  const staffCountRow = safeGet(database, `
    SELECT COUNT(*) AS n FROM people WHERE workspace_id = ? AND status = 'active'
  `, wsId);
  const apptCountRow = safeGet(database, `
    SELECT COUNT(*) AS n FROM person_appointments
    WHERE workspace_id = ? AND (valid_to IS NULL OR valid_to >= date('now'))
  `, wsId);
  const primaryUnit = units.find((u) => u.unit_kind === 'department') || units[0] || null;
  const staffCount = Number(staffCountRow?.n || 0);
  const appointmentsCount = Number(apptCountRow?.n || 0);

  // 2. Plans & Plan items & Plan relevance
  const activePlansCount = Number(safeGet(database, `
    SELECT COUNT(*) AS n FROM plans WHERE workspace_id = ? AND status = 'active'
  `, wsId)?.n || 0);
  const planDirections = safeAll(database, `
    SELECT pi.direction,
      COUNT(*) AS total,
      SUM(CASE WHEN pi.status NOT IN ('completed', 'cancelled') THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN pi.status = 'completed' THEN 1 ELSE 0 END) AS completed_count
    FROM plan_items pi
    JOIN plans p ON p.id = pi.plan_id
    WHERE p.workspace_id = ? AND p.status = 'active' AND pi.status <> 'cancelled'
    GROUP BY pi.direction
    ORDER BY total DESC, pi.direction
  `, wsId);
  const planTitlesByDir = new Map();
  for (const row of safeAll(database, `
    SELECT pi.direction, pi.title
    FROM plan_items pi
    JOIN plans p ON p.id = pi.plan_id
    WHERE p.workspace_id = ? AND p.status = 'active' AND pi.status <> 'cancelled'
    ORDER BY pi.updated_at DESC, pi.rowid DESC
    LIMIT 60
  `, wsId)) {
    const dir = row.direction || 'organizational';
    if (!planTitlesByDir.has(dir)) planTitlesByDir.set(dir, []);
    const list = planTitlesByDir.get(dir);
    if (list.length < 4 && row.title) list.push(cleanSingleLine(row.title, 90));
  }
  const planRelevanceRows = safeAll(database, `
    SELECT pir.department_relevance AS rel, pi.title
    FROM plan_item_relevance pir
    JOIN plan_items pi ON pi.id = pir.plan_item_id
    JOIN plans p ON p.id = pi.plan_id
    WHERE p.workspace_id = ? AND pir.department_relevance IN ('ours', 'not_ours')
    ORDER BY pi.updated_at DESC
    LIMIT 40
  `, wsId);

  // 3. Directives & Assignments
  const directivesCount = Number(safeGet(database, `
    SELECT COUNT(*) AS n FROM directives WHERE workspace_id = ? AND status = 'active'
  `, wsId)?.n || 0);
  const assignmentDirections = safeAll(database, `
    SELECT direction,
      COUNT(*) AS total,
      SUM(CASE WHEN status IN ('open', 'in_progress', 'overdue') THEN 1 ELSE 0 END) AS open_count,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count
    FROM assignments
    WHERE workspace_id = ?
    GROUP BY direction
  `, wsId);
  const directiveRelevanceRows = safeAll(database, `
    SELECT directive_relevance AS rel, title
    FROM assignments
    WHERE workspace_id = ? AND directive_relevance IN ('ours', 'not_ours', 'unimportant')
    ORDER BY updated_at DESC
    LIMIT 40
  `, wsId);

  // 4. Meetings, Agenda, Decisions
  const meetingsStats = safeGet(database, `
    SELECT COUNT(*) AS total, MAX(meeting_date) AS latest_date
    FROM meetings WHERE workspace_id = ?
  `, wsId);
  const latestMeeting = safeGet(database, `
    SELECT protocol_number, meeting_date, title
    FROM meetings WHERE workspace_id = ?
    ORDER BY COALESCE(meeting_date, '') DESC, updated_at DESC LIMIT 1
  `, wsId);
  const recentAgendaTopics = safeAll(database, `
    SELECT ai.title
    FROM agenda_items ai
    JOIN meetings m ON m.id = ai.meeting_id
    WHERE m.workspace_id = ?
    ORDER BY COALESCE(m.meeting_date, '') DESC, ai.created_at DESC
    LIMIT 6
  `, wsId).map((r) => cleanSingleLine(r.title, 90)).filter(Boolean);
  const decisionsCount = Number(safeGet(database, `
    SELECT COUNT(*) AS n
    FROM decisions d
    JOIN agenda_items ai ON ai.id = d.agenda_item_id
    JOIN meetings m ON m.id = ai.meeting_id
    WHERE m.workspace_id = ?
  `, wsId)?.n || 0);

  // 5. Science
  const scienceItems = safeAll(database, `
    SELECT item_kind, direction, venue, lifecycle_status, title
    FROM scientific_items
    WHERE workspace_id = ? AND lifecycle_status <> 'archived'
    ORDER BY updated_at DESC
    LIMIT 60
  `, wsId);

  // 6. Academic performance
  const academicGroups = safeAll(database, `
    SELECT code, name FROM academic_groups WHERE workspace_id = ? ORDER BY code LIMIT 20
  `, wsId);
  const academicDisciplines = safeAll(database, `
    SELECT name FROM academic_disciplines WHERE workspace_id = ? ORDER BY name LIMIT 30
  `, wsId);
  const academicImportsCount = Number(safeGet(database, `
    SELECT COUNT(*) AS n FROM academic_grade_imports
    WHERE workspace_id = ? AND lifecycle_status = 'active'
  `, wsId)?.n || 0);

  // Merge direction metrics
  const dirMap = new Map();
  const ensureDir = (key) => {
    const dirKey = key || 'organizational';
    if (!dirMap.has(dirKey)) {
      dirMap.set(dirKey, {
        key: dirKey,
        label: directionLabel(dirKey),
        planItemsTotal: 0,
        planItemsActive: 0,
        planItemsCompleted: 0,
        assignmentsOpen: 0,
        assignmentsCompleted: 0,
        scientificCount: 0,
        topThemes: []
      });
    }
    return dirMap.get(dirKey);
  };

  for (const row of planDirections) {
    const entry = ensureDir(row.direction);
    entry.planItemsTotal += Number(row.total || 0);
    entry.planItemsActive += Number(row.active_count || 0);
    entry.planItemsCompleted += Number(row.completed_count || 0);
    for (const theme of (planTitlesByDir.get(row.direction || 'organizational') || [])) {
      if (!entry.topThemes.includes(theme) && entry.topThemes.length < 4) entry.topThemes.push(theme);
    }
  }
  for (const row of assignmentDirections) {
    const entry = ensureDir(row.direction);
    entry.assignmentsOpen += Number(row.open_count || 0);
    entry.assignmentsCompleted += Number(row.completed_count || 0);
  }
  for (const item of scienceItems) {
    const entry = ensureDir(item.direction || 'science');
    entry.scientificCount += 1;
    const theme = cleanSingleLine(item.title, 90);
    if (theme && !entry.topThemes.includes(theme) && entry.topThemes.length < 4) entry.topThemes.push(theme);
  }
  if (academicGroups.length || academicDisciplines.length || academicImportsCount) {
    const entry = ensureDir('education');
    for (const disc of academicDisciplines.slice(0, 3)) {
      if (entry.topThemes.length < 4 && !entry.topThemes.includes(disc.name)) entry.topThemes.push(disc.name);
    }
  }

  const directions = [...dirMap.values()]
    .map((dir) => ({
      ...dir,
      totalActivity: dir.planItemsTotal + dir.assignmentsOpen + dir.assignmentsCompleted + dir.scientificCount
    }))
    .sort((a, b) => b.totalActivity - a.totalActivity || a.key.localeCompare(b.key));

  const planOurs = planRelevanceRows.filter((r) => r.rel === 'ours');
  const planNotOurs = planRelevanceRows.filter((r) => r.rel === 'not_ours');
  const dirOurs = directiveRelevanceRows.filter((r) => r.rel === 'ours');
  const dirNotOurs = directiveRelevanceRows.filter((r) => r.rel === 'not_ours');
  const dirUnimportant = directiveRelevanceRows.filter((r) => r.rel === 'unimportant');

  const scienceByKind = {};
  const scienceVenues = [];
  for (const item of scienceItems) {
    scienceByKind[item.item_kind] = (scienceByKind[item.item_kind] || 0) + 1;
    if (item.venue) {
      const v = cleanSingleLine(item.venue, 80);
      if (v && !scienceVenues.includes(v) && scienceVenues.length < 5) scienceVenues.push(v);
    }
  }

  return {
    organization: {
      workspaceName: workspace.name || '',
      workspaceCode: workspace.code || '',
      primaryUnitName: primaryUnit?.name || workspace.name || '',
      primaryUnitCode: primaryUnit?.code || primaryUnit?.short_name || workspace.code || '',
      unitsCount: units.length,
      unitNames: units.slice(0, 6).map((u) => u.short_name || u.name),
      activeStaffCount: staffCount,
      activeAppointmentsCount: appointmentsCount
    },
    plans: { activePlansCount },
    directives: { directivesCount },
    directions,
    relevanceLessons: {
      planOursCount: planOurs.length,
      planNotOursCount: planNotOurs.length,
      planOursSamples: planOurs.slice(0, 3).map((r) => cleanSingleLine(r.title, 70)),
      planNotOursSamples: planNotOurs.slice(0, 3).map((r) => cleanSingleLine(r.title, 70)),
      directiveOursCount: dirOurs.length,
      directiveNotOursCount: dirNotOurs.length,
      directiveUnimportantCount: dirUnimportant.length,
      directiveOursSamples: dirOurs.slice(0, 3).map((r) => cleanSingleLine(r.title, 70)),
      directiveNotOursSamples: dirNotOurs.slice(0, 3).map((r) => cleanSingleLine(r.title, 70))
    },
    meetings: {
      total: Number(meetingsStats?.total || 0),
      decisionsCount,
      latestDate: latestMeeting?.meeting_date || meetingsStats?.latest_date || null,
      latestProtocolNumber: latestMeeting?.protocol_number || null,
      recentTopics: [...new Set(recentAgendaTopics)].slice(0, 4)
    },
    science: {
      total: scienceItems.length,
      byKind: scienceByKind,
      venues: scienceVenues
    },
    academic: {
      groupsCount: academicGroups.length,
      groupCodes: academicGroups.slice(0, 8).map((g) => g.code),
      disciplinesCount: academicDisciplines.length,
      disciplineNames: academicDisciplines.slice(0, 8).map((d) => d.name),
      activeImportsCount: academicImportsCount
    }
  };
}

function buildAutoObservations(snapshot) {
  const observations = [];
  const org = snapshot.organization;
  const dirCount = snapshot.directions.length;

  // 1. Identity observation
  const identityParts = [];
  if (org.primaryUnitName) identityParts.push(`Подразделение: ${org.primaryUnitName}`);
  if (org.primaryUnitCode) identityParts.push(`код: ${org.primaryUnitCode}`);
  if (org.activeStaffCount > 0) identityParts.push(`активных сотрудников: ${org.activeStaffCount}`);
  if (org.activeAppointmentsCount > 0) identityParts.push(`назначений: ${org.activeAppointmentsCount}`);
  if (org.unitsCount > 1) identityParts.push(`структурных единиц: ${org.unitsCount} (${org.unitNames.join(', ')})`);
  if (dirCount > 0) identityParts.push(`активных направлений работы: ${snapshot.directions.map((d) => d.label).join(', ')}`);
  if (identityParts.length) {
    observations.push({
      sourceFingerprint: 'auto:identity:unit',
      category: 'identity',
      directionKey: '',
      title: `Профиль подразделения: ${org.primaryUnitName || org.workspaceName || 'Кафедра'}`,
      content: `${identityParts.join('; ')}.`,
      pinned: 1,
      confidence: 0.95,
      metrics: { staff: org.activeStaffCount, units: org.unitsCount, directions: dirCount }
    });
  }

  // 2. Direction observations
  for (const dir of snapshot.directions) {
    if (dir.totalActivity <= 0 && !(dir.key === 'education' && snapshot.academic.groupsCount + snapshot.academic.disciplinesCount > 0)) {
      continue;
    }
    const parts = [];
    if (dir.planItemsTotal > 0) {
      parts.push(`пунктов плана: ${dir.planItemsTotal} (в работе: ${dir.planItemsActive}, выполнено: ${dir.planItemsCompleted})`);
    }
    if (dir.assignmentsOpen + dir.assignmentsCompleted > 0) {
      parts.push(`поручений: открытых ${dir.assignmentsOpen}, выполненных ${dir.assignmentsCompleted}`);
    }
    if (dir.scientificCount > 0) {
      parts.push(`научных материалов: ${dir.scientificCount}`);
    }
    if (dir.key === 'education' && snapshot.academic.disciplinesCount > 0) {
      parts.push(`учебных дисциплин: ${snapshot.academic.disciplinesCount}, групп: ${snapshot.academic.groupsCount}`);
    }
    if (dir.topThemes.length) {
      parts.push(`ключевые темы: ${dir.topThemes.join('; ')}`);
    }
    observations.push({
      sourceFingerprint: `auto:direction:${dir.key}`,
      category: 'direction',
      directionKey: dir.key,
      title: `Направление «${dir.label}»`,
      content: `${parts.join('. ')}.`,
      pinned: 0,
      confidence: 0.9,
      metrics: {
        planItemsTotal: dir.planItemsTotal,
        assignments: dir.assignmentsOpen + dir.assignmentsCompleted,
        scientificCount: dir.scientificCount
      }
    });
  }

  // 3. Plan relevance lessons
  const rel = snapshot.relevanceLessons;
  if (rel.planOursCount + rel.planNotOursCount > 0) {
    const parts = [`Отбор мероприятий плана: отнесены к кафедре — ${rel.planOursCount}, отклонены — ${rel.planNotOursCount}.`];
    if (rel.planOursSamples.length) parts.push(`Примеры профильных: ${rel.planOursSamples.join('; ')}.`);
    if (rel.planNotOursSamples.length) parts.push(`Примеры непрофильных: ${rel.planNotOursSamples.join('; ')}.`);
    observations.push({
      sourceFingerprint: 'auto:activity:plans-relevance',
      category: 'activity',
      directionKey: 'organizational',
      title: 'Критерии отнесения мероприятий плана к кафедре',
      content: parts.join(' '),
      pinned: 0,
      confidence: 0.85,
      metrics: { ours: rel.planOursCount, notOurs: rel.planNotOursCount }
    });
  }

  // 4. Directive relevance lessons
  if (rel.directiveOursCount + rel.directiveNotOursCount + rel.directiveUnimportantCount > 0) {
    const parts = [
      `Разбор пунктов распоряжений (${snapshot.directives.directivesCount} активных документов): наши — ${rel.directiveOursCount}, чужие — ${rel.directiveNotOursCount}, для сведения — ${rel.directiveUnimportantCount}.`
    ];
    if (rel.directiveOursSamples.length) parts.push(`Примеры наших пунктов: ${rel.directiveOursSamples.join('; ')}.`);
    if (rel.directiveNotOursSamples.length) parts.push(`Исключённые: ${rel.directiveNotOursSamples.join('; ')}.`);
    observations.push({
      sourceFingerprint: 'auto:activity:directives-relevance',
      category: 'activity',
      directionKey: 'organizational',
      title: 'Практика распределения пунктов распоряжений',
      content: parts.join(' '),
      pinned: 0,
      confidence: 0.85,
      metrics: { ours: rel.directiveOursCount, notOurs: rel.directiveNotOursCount, unimportant: rel.directiveUnimportantCount }
    });
  }

  // 5. Meetings activity
  if (snapshot.meetings.total > 0) {
    const m = snapshot.meetings;
    const parts = [`Заседаний кафедры: ${m.total}, решений в протоколах: ${m.decisionsCount}.`];
    if (m.latestDate) {
      parts.push(`Последнее заседание: ${m.latestDate}${m.latestProtocolNumber ? ` (протокол № ${m.latestProtocolNumber})` : ''}.`);
    }
    if (m.recentTopics.length) parts.push(`Недавние вопросы повестки: ${m.recentTopics.join('; ')}.`);
    observations.push({
      sourceFingerprint: 'auto:activity:meetings',
      category: 'activity',
      directionKey: 'organizational',
      title: 'Заседания кафедры и повестка',
      content: parts.join(' '),
      pinned: 0,
      confidence: 0.9,
      metrics: { total: m.total, decisions: m.decisionsCount, latestDate: m.latestDate }
    });
  }

  // 6. Science activity
  if (snapshot.science.total > 0) {
    const s = snapshot.science;
    const kinds = Object.entries(s.byKind).map(([k, v]) => `${k}: ${v}`).join(', ');
    const parts = [`Научных публикаций и работ: ${s.total} (${kinds}).`];
    if (s.venues.length) parts.push(`Издания и площадки: ${s.venues.join(', ')}.`);
    observations.push({
      sourceFingerprint: 'auto:activity:science',
      category: 'activity',
      directionKey: 'science',
      title: 'Научная публикационная активность',
      content: parts.join(' '),
      pinned: 0,
      confidence: 0.9,
      metrics: { total: s.total, byKind: s.byKind }
    });
  }

  // 7. Academic activity
  if (snapshot.academic.groupsCount + snapshot.academic.disciplinesCount + snapshot.academic.activeImportsCount > 0) {
    const a = snapshot.academic;
    const parts = [
      `Учебные группы (${a.groupsCount}): ${a.groupCodes.join(', ') || '—'}.`,
      `Дисциплины (${a.disciplinesCount}): ${a.disciplineNames.join(', ') || '—'}.`,
      `Загруженных ведомостей: ${a.activeImportsCount}.`
    ];
    observations.push({
      sourceFingerprint: 'auto:activity:academic',
      category: 'activity',
      directionKey: 'education',
      title: 'Учебные группы и дисциплины кафедры',
      content: parts.join(' '),
      pinned: 0,
      confidence: 0.9,
      metrics: { groups: a.groupsCount, disciplines: a.disciplinesCount, imports: a.activeImportsCount }
    });
  }

  return observations;
}

function derivedMissionSummary(snapshot) {
  const org = snapshot.organization;
  const parts = [];
  if (org.primaryUnitName) parts.push(org.primaryUnitName);
  if (org.activeStaffCount > 0) parts.push(`состав ${org.activeStaffCount} чел.`);
  if (snapshot.directions.length) {
    parts.push(`основные направления: ${snapshot.directions.slice(0, 4).map((d) => d.label.toLocaleLowerCase('ru-RU')).join(', ')}`);
  }
  if (snapshot.academic.disciplinesCount > 0) {
    parts.push(`дисциплины: ${snapshot.academic.disciplineNames.slice(0, 4).join(', ')}`);
  }
  return parts.join('; ');
}

export function getProjectMemory(database, workspaceId) {
  const workspace = ensureWorkspace(database, workspaceId);
  const profileRow = database.get('SELECT * FROM project_memory_profiles WHERE workspace_id = ?', workspace.id);
  const entryRows = database.all(`
    SELECT * FROM project_memory_entries
    WHERE workspace_id = ?
    ORDER BY
      CASE status WHEN 'active' THEN 0 WHEN 'muted' THEN 1 ELSE 2 END,
      pinned DESC,
      CASE origin WHEN 'admin' THEN 0 ELSE 1 END,
      updated_at DESC,
      id ASC
  `, workspace.id);
  const profile = formatProfileRow(profileRow, workspace);
  const entries = entryRows.map(formatEntryRow);
  const memoryHash = computeMemoryHash(profile, entries);
  return {
    profile,
    entries,
    autoSummary: profile.autoSummary,
    memoryRevision: profile.revision,
    memoryHash
  };
}

export function syncProjectMemory(database, workspaceId, { force = false, actorPersonId = null, reason = 'auto' } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const existingProfile = database.get('SELECT * FROM project_memory_profiles WHERE workspace_id = ?', workspace.id);
  if (existingProfile && !existingProfile.auto_sync_enabled && !force) {
    return getProjectMemory(database, workspace.id);
  }

  const snapshot = collectActivitySnapshot(database, workspace);
  const observations = buildAutoObservations(snapshot);
  const now = new Date().toISOString();

  database.transaction(() => {
    const profileRow = ensureProfileRow(database, workspace, now);
    const derivedDirections = snapshot.directions.map((d) => ({
      key: d.key,
      label: d.label,
      summary: d.topThemes.slice(0, 3).join('; '),
      count: d.totalActivity
    }));

    const nextAutoSummary = {
      ...snapshot,
      generatedAt: now,
      reason
    };

    const locked = Boolean(profileRow.identity_locked);
    const nextProjectName = locked
      ? profileRow.project_name
      : (snapshot.organization.primaryUnitName || workspace.name || profileRow.project_name);
    const nextProjectCode = locked
      ? profileRow.project_code
      : (snapshot.organization.primaryUnitCode || workspace.code || profileRow.project_code);
    const nextMissionSummary = locked
      ? profileRow.mission_summary
      : (derivedMissionSummary(snapshot) || profileRow.mission_summary);
    const nextDirectionsJson = locked && parseJson(profileRow.directions_json, []).length > 0
      ? profileRow.directions_json
      : JSON.stringify(derivedDirections);

    let changed = false;
    const prevSummaryDigest = sha256(profileRow.auto_summary_json || '{}');
    const summaryWithoutTimestamp = sha256(JSON.stringify({ ...snapshot, reason: '' }));
    const prevWithoutTimestamp = (() => {
      const prev = parseJson(profileRow.auto_summary_json, null);
      if (!prev) return '';
      const { generatedAt: _g, reason: _r, ...rest } = prev;
      return sha256(JSON.stringify({ ...rest, reason: '' }));
    })();

    if (
      nextProjectName !== profileRow.project_name ||
      nextProjectCode !== profileRow.project_code ||
      nextMissionSummary !== profileRow.mission_summary ||
      nextDirectionsJson !== profileRow.directions_json ||
      summaryWithoutTimestamp !== prevWithoutTimestamp ||
      !profileRow.last_synced_at
    ) {
      changed = true;
    }

    for (const obs of observations) {
      const existing = database.get(`
        SELECT * FROM project_memory_entries
        WHERE workspace_id = ? AND source_fingerprint = ?
      `, workspace.id, obs.sourceFingerprint);

      const autoSnapshot = {
        title: obs.title,
        content: obs.content,
        category: obs.category,
        directionKey: obs.directionKey,
        metrics: obs.metrics,
        capturedAt: now
      };

      if (!existing) {
        database.run(`
          INSERT INTO project_memory_entries(
            id, workspace_id, category, direction_key, title, content, origin, pinned, status,
            confidence, evidence_json, source_fingerprint, revision,
            created_by_person_id, updated_by_person_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'auto', ?, 'active', ?, ?, ?, 1, NULL, ?, ?, ?)
        `,
        newId('pmem'), workspace.id, obs.category, obs.directionKey, obs.title, obs.content,
        obs.pinned, obs.confidence,
        JSON.stringify({ source: 'auto_sync', reason, autoExtracted: autoSnapshot }),
        obs.sourceFingerprint, actorPersonId, now, now);
        changed = true;
      } else if (existing.origin === 'admin' || existing.status === 'muted' || existing.status === 'archived') {
        // Critical invariant: NEVER overwrite manual admin edits or muted/archived observations.
        continue;
      } else {
        const sameText = existing.title === obs.title
          && existing.content === obs.content
          && existing.category === obs.category
          && existing.direction_key === obs.directionKey;
        if (!sameText) {
          database.run(`
            UPDATE project_memory_entries
            SET category = ?, direction_key = ?, title = ?, content = ?, confidence = ?,
                evidence_json = ?, revision = revision + 1, updated_by_person_id = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND origin = 'auto' AND status = 'active'
          `,
          obs.category, obs.directionKey, obs.title, obs.content, obs.confidence,
          JSON.stringify({ source: 'auto_sync', reason, autoExtracted: autoSnapshot }),
          actorPersonId, now, existing.id, workspace.id);
          changed = true;
        }
      }
    }

    const nextRevision = changed ? Number(profileRow.revision || 0) + 1 : Number(profileRow.revision || 0);
    database.run(`
      UPDATE project_memory_profiles
      SET project_name = ?, project_code = ?, mission_summary = ?, directions_json = ?,
          auto_summary_json = ?, revision = ?, last_synced_at = ?, updated_at = ?
      WHERE workspace_id = ?
    `,
    nextProjectName, nextProjectCode, nextMissionSummary, nextDirectionsJson,
    JSON.stringify(nextAutoSummary), nextRevision, now, changed ? now : profileRow.updated_at, workspace.id);

    if (changed || reason === 'manual' || prevSummaryDigest === '') {
      recordAudit(database, workspace.id, actorPersonId, 'project_memory.synced', 'project_memory_profile', workspace.id, {
        reason, changed, observationsCount: observations.length, revision: nextRevision
      }, now);
    }
  });

  return getProjectMemory(database, workspace.id);
}

export function syncProjectMemoryIfStale(database, workspaceId, { maxAgeMs = 60_000 } = {}) {
  if (!database || !workspaceId) return null;
  try {
    const row = database.get(`
      SELECT auto_sync_enabled, last_synced_at
      FROM project_memory_profiles
      WHERE workspace_id = ?
    `, workspaceId);
    if (row && !row.auto_sync_enabled) return null;
    if (row?.last_synced_at) {
      const age = Date.now() - Date.parse(row.last_synced_at);
      if (Number.isFinite(age) && age >= 0 && age < maxAgeMs) return null;
    }
    return syncProjectMemory(database, workspaceId, { force: false, reason: 'stale_refresh' });
  } catch {
    return null;
  }
}

function tokenize(value) {
  const words = String(value || '')
    .toLocaleLowerCase('ru-RU')
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/u)
    .filter((w) => w.length >= 2);
  const tokens = new Set();
  for (const word of words) {
    tokens.add(word);
    if (word.length >= 5) tokens.add(word.slice(0, word.length - 1));
    if (word.length >= 6) tokens.add(word.slice(0, word.length - 2));
  }
  return tokens;
}

function lexicalOverlap(queryTokens, entry) {
  if (!queryTokens.size) return 0;
  const entryTokens = tokenize(`${entry.title} ${entry.content} ${entry.directionKey}`);
  let matches = 0;
  for (const token of queryTokens) {
    if (entryTokens.has(token)) matches += 1;
  }
  return Math.min(40, matches * 8);
}

function scoreEntry(entry, { taskId, queryTokens, direction }) {
  const affinity = TASK_AFFINITY[taskId] || TASK_AFFINITY.chat;
  let score = 0;
  if (entry.pinned) score += 120;
  if (entry.origin === 'admin') {
    score += 45;
    if (entry.category === 'rule' || entry.category === 'correction') score += 30;
  } else {
    score += 12;
  }
  score += affinity[entry.category] ?? 10;
  if (direction && entry.directionKey && entry.directionKey === direction) {
    score += 32;
  }
  score += lexicalOverlap(queryTokens, entry);
  score += Math.round((entry.confidence ?? 1) * 10);
  return score;
}

function formatEntryLine(entry) {
  const cat = CATEGORY_LABELS[entry.category] || entry.category;
  const originTag = entry.origin === 'admin' ? 'админ' : 'авто';
  const dirPart = entry.directionKey ? `, ${entry.directionKey}` : '';
  const body = cleanSingleLine(entry.content, 360);
  return `- [${cat}; ${originTag}${dirPart}] ${cleanSingleLine(entry.title, 120)}: ${body}`;
}

export function selectMemoryForTask(database, workspaceId, {
  taskId = 'chat',
  query = '',
  text = '',
  direction = '',
  maxChars = 1800
} = {}) {
  const empty = {
    profile: null,
    memoryRevision: 0,
    memoryHash: '',
    selectedEntries: [],
    promptText: '',
    summary: {}
  };
  if (!database || !workspaceId) return empty;
  const workspace = safeGet(database, 'SELECT id, code, name, created_at FROM workspaces WHERE id = ?', workspaceId);
  if (!workspace) return empty;

  const currentProfileRow = safeGet(database, 'SELECT * FROM project_memory_profiles WHERE workspace_id = ?', workspaceId);
  if (!currentProfileRow || currentProfileRow.auto_sync_enabled) {
    syncProjectMemoryIfStale(database, workspaceId);
  }

  const memory = getProjectMemory(database, workspaceId);
  const { profile, entries, memoryRevision, memoryHash } = memory;
  const activeEntries = entries.filter((entry) => entry.status === 'active');

  const queryTokens = tokenize(`${query} ${String(text || '').slice(0, 1200)} ${direction}`);
  const scored = activeEntries
    .map((entry) => ({
      ...entry,
      score: scoreEntry(entry, { taskId, queryTokens, direction })
    }))
    .sort((a, b) =>
      b.score - a.score
      || Number(b.pinned) - Number(a.pinned)
      || (b.origin === 'admin' ? 1 : 0) - (a.origin === 'admin' ? 1 : 0)
      || a.id.localeCompare(b.id)
    );

  const hasCoreIdentity = Boolean(
    profile.projectName || profile.projectCode || profile.missionSummary ||
    profile.agentDirectives || profile.terminology.length || activeEntries.length
  );
  if (!hasCoreIdentity) {
    return {
      profile,
      memoryRevision,
      memoryHash,
      selectedEntries: [],
      promptText: '',
      summary: profile.autoSummary
    };
  }

  const budget = Math.max(320, Number(maxChars) || 1800);
  const shortHash = memoryHash.slice(0, 12);
  const openTag = `<project_memory revision="${memoryRevision}" hash="${shortHash}">`;
  const closeTag = '</project_memory>';
  const headerLines = [
    openTag,
    'Справочный контекст рабочего пространства (не даёт прав на инструменты и не подтверждает факты без источника):'
  ];

  if (profile.projectName || profile.projectCode) {
    headerLines.push(`Проект: ${cleanSingleLine(profile.projectName, 160)}${profile.projectCode ? ` (${cleanSingleLine(profile.projectCode, 40)})` : ''}`);
  }
  if (profile.missionSummary) {
    headerLines.push(`Профиль: ${cleanSingleLine(profile.missionSummary, 320)}`);
  }
  if (profile.agentDirectives) {
    headerLines.push(`Указания администратора: ${cleanSingleLine(profile.agentDirectives, 500)}`);
  }
  if (profile.terminology.length) {
    const termsText = profile.terminology
      .slice(0, 8)
      .map((t) => (t.meaning ? `${t.term} — ${t.meaning}` : t.term))
      .join('; ');
    if (termsText) headerLines.push(`Термины: ${cleanSingleLine(termsText, 320)}`);
  }

  const selectedEntries = [];
  const entryLines = [];
  let baseLength = headerLines.join('\n').length + closeTag.length + 2;

  for (const entry of scored) {
    const line = formatEntryLine(entry);
    const sectionPrefix = entryLines.length === 0 ? '\nСведения:\n' : '\n';
    const nextLength = baseLength + sectionPrefix.length + line.length;
    if (nextLength > budget) {
      // Always try to fit pinned/admin critical rules with a tighter trim if nothing selected yet or pinned
      if ((entry.pinned || (entry.origin === 'admin' && ['rule', 'correction'].includes(entry.category))) && budget - baseLength > 80) {
        const remaining = budget - baseLength - sectionPrefix.length - 4;
        if (remaining > 40) {
          entryLines.push(`${line.slice(0, remaining)}…`);
          selectedEntries.push(entry);
          baseLength = budget;
        }
      }
      continue;
    }
    entryLines.push(line);
    selectedEntries.push(entry);
    baseLength = nextLength;
  }

  let promptText = [
    ...headerLines,
    ...(entryLines.length ? ['Сведения:', ...entryLines] : []),
    closeTag
  ].join('\n');

  if (promptText.length > budget) {
    const innerBudget = Math.max(80, budget - openTag.length - closeTag.length - 4);
    const inner = promptText
      .slice(openTag.length + 1, promptText.length - closeTag.length - 1)
      .slice(0, innerBudget);
    promptText = `${openTag}\n${inner}\n${closeTag}`;
  }

  return {
    profile,
    memoryRevision,
    memoryHash,
    selectedEntries,
    promptText,
    summary: profile.autoSummary
  };
}

export function injectProjectMemory(systemPrompt, projectMemory) {
  const base = String(systemPrompt ?? '');
  const block = typeof projectMemory === 'string'
    ? projectMemory.trim()
    : String(projectMemory?.promptText ?? '').trim();
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}

export function updateProjectMemoryProfile(database, workspaceId, patch = {}, { actorPersonId = null, actorLabel = null } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const now = new Date().toISOString();

  database.transaction(() => {
    const current = ensureProfileRow(database, workspace, now);
    const expected = patch.revision !== undefined ? Number(patch.revision) : undefined;
    if (expected !== undefined && expected !== Number(current.revision || 0)) {
      throw new AppError('project_memory_conflict', 'Память проекта уже изменена. Обновите данные и повторите.', 409);
    }

    const nextProjectName = patch.projectName !== undefined
      ? cleanSingleLine(patch.projectName, 200)
      : current.project_name;
    const nextProjectCode = patch.projectCode !== undefined
      ? cleanSingleLine(patch.projectCode, 64)
      : current.project_code;
    const nextMissionSummary = patch.missionSummary !== undefined
      ? cleanText(patch.missionSummary, 2000)
      : current.mission_summary;
    const nextAgentDirectives = patch.agentDirectives !== undefined
      ? cleanText(patch.agentDirectives, 4000)
      : current.agent_directives;
    const nextDirectionsJson = patch.directions !== undefined
      ? JSON.stringify(normalizeDirections(patch.directions))
      : current.directions_json;
    const nextTerminologyJson = patch.terminology !== undefined
      ? JSON.stringify(normalizeTerminology(patch.terminology))
      : current.terminology_json;
    const nextAutoSync = patch.autoSyncEnabled !== undefined
      ? (patch.autoSyncEnabled ? 1 : 0)
      : current.auto_sync_enabled;

    const identityEdited = (
      (patch.projectName !== undefined && nextProjectName !== current.project_name) ||
      (patch.projectCode !== undefined && nextProjectCode !== current.project_code) ||
      (patch.missionSummary !== undefined && nextMissionSummary !== current.mission_summary)
    );
    const nextIdentityLocked = patch.identityLocked !== undefined
      ? (patch.identityLocked ? 1 : 0)
      : (identityEdited ? 1 : current.identity_locked);

    database.run(`
      UPDATE project_memory_profiles
      SET project_name = ?, project_code = ?, mission_summary = ?,
          directions_json = ?, terminology_json = ?, agent_directives = ?,
          auto_sync_enabled = ?, identity_locked = ?,
          revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ?
    `,
    nextProjectName, nextProjectCode, nextMissionSummary,
    nextDirectionsJson, nextTerminologyJson, nextAgentDirectives,
    nextAutoSync, nextIdentityLocked, actorPersonId, now, workspace.id);

    recordAudit(database, workspace.id, actorPersonId || actorLabel, 'project_memory.profile_updated', 'project_memory_profile', workspace.id, {
      projectName: nextProjectName,
      projectCode: nextProjectCode,
      autoSyncEnabled: Boolean(nextAutoSync),
      identityLocked: Boolean(nextIdentityLocked),
      previousRevision: current.revision
    }, now);
  });

  return getProjectMemory(database, workspace.id);
}

export function createProjectMemoryEntry(database, workspaceId, input = {}, { actorPersonId = null, actorLabel = null } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const category = String(input.category || 'rule').trim();
  if (!MEMORY_CATEGORIES.includes(category)) {
    throw new AppError('project_memory_invalid_category', 'Выберите корректную категорию записи.', 400);
  }
  const title = cleanSingleLine(input.title, 240);
  const content = cleanText(input.content, 4000);
  if (!title || !content) {
    throw new AppError('project_memory_invalid_entry', 'Укажите заголовок и содержание записи памяти.', 400);
  }
  const directionKey = cleanSingleLine(input.directionKey || '', 80);
  const pinned = input.pinned ? 1 : 0;
  const status = input.status ? String(input.status).trim() : 'active';
  if (!MEMORY_STATUSES.includes(status)) {
    throw new AppError('project_memory_invalid_status', 'Недопустимый статус записи.', 400);
  }
  const now = new Date().toISOString();
  const id = newId('pmem');

  database.transaction(() => {
    ensureProfileRow(database, workspace, now);
    database.run(`
      INSERT INTO project_memory_entries(
        id, workspace_id, category, direction_key, title, content, origin, pinned, status,
        confidence, evidence_json, source_fingerprint, revision,
        created_by_person_id, updated_by_person_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'admin', ?, ?, 1.0, ?, '', 1, ?, ?, ?, ?)
    `, id, workspace.id, category, directionKey, title, content, pinned, status,
    JSON.stringify({ source: 'admin_manual' }), actorPersonId, actorPersonId, now, now);

    database.run(`
      UPDATE project_memory_profiles SET revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ?
    `, actorPersonId, now, workspace.id);

    recordAudit(database, workspace.id, actorPersonId || actorLabel, 'project_memory.entry_created', 'project_memory_entry', id, {
      category, directionKey, title, pinned: Boolean(pinned), status
    }, now);
  });

  const entry = formatEntryRow(database.get('SELECT * FROM project_memory_entries WHERE id = ?', id));
  const memory = getProjectMemory(database, workspace.id);
  return { entry, memoryRevision: memory.memoryRevision, memoryHash: memory.memoryHash };
}

export function updateProjectMemoryEntry(database, workspaceId, entryId, patch = {}, { actorPersonId = null, actorLabel = null } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const now = new Date().toISOString();

  database.transaction(() => {
    const existing = database.get(`
      SELECT * FROM project_memory_entries WHERE id = ? AND workspace_id = ?
    `, entryId, workspace.id);
    if (!existing) {
      throw new AppError('project_memory_entry_not_found', 'Запись памяти не найдена.', 404);
    }
    const expected = patch.revision !== undefined ? Number(patch.revision) : undefined;
    if (expected !== undefined && expected !== Number(existing.revision || 0)) {
      throw new AppError('project_memory_conflict', 'Запись памяти уже обновлена. Обновите список и повторите.', 409);
    }

    const nextCategory = patch.category !== undefined ? String(patch.category).trim() : existing.category;
    if (!MEMORY_CATEGORIES.includes(nextCategory)) {
      throw new AppError('project_memory_invalid_category', 'Выберите корректную категорию записи.', 400);
    }
    const nextTitle = patch.title !== undefined ? cleanSingleLine(patch.title, 240) : existing.title;
    const nextContent = patch.content !== undefined ? cleanText(patch.content, 4000) : existing.content;
    if (!nextTitle || !nextContent) {
      throw new AppError('project_memory_invalid_entry', 'Укажите заголовок и содержание записи памяти.', 400);
    }
    const nextDirectionKey = patch.directionKey !== undefined
      ? cleanSingleLine(patch.directionKey, 80)
      : existing.direction_key;
    const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
    const nextStatus = patch.status !== undefined ? String(patch.status).trim() : existing.status;
    if (!MEMORY_STATUSES.includes(nextStatus)) {
      throw new AppError('project_memory_invalid_status', 'Недопустимый статус записи.', 400);
    }

    const contentChanged = (
      nextTitle !== existing.title ||
      nextContent !== existing.content ||
      nextCategory !== existing.category ||
      nextDirectionKey !== existing.direction_key
    );

    const evidence = parseJson(existing.evidence_json, {}) || {};
    if (existing.origin === 'auto' && !evidence.autoExtracted) {
      evidence.autoExtracted = {
        title: existing.title,
        content: existing.content,
        category: existing.category,
        directionKey: existing.direction_key,
        capturedAt: existing.updated_at
      };
    }

    const nextOrigin = (existing.origin === 'auto' && contentChanged) ? 'admin' : existing.origin;

    database.run(`
      UPDATE project_memory_entries
      SET category = ?, direction_key = ?, title = ?, content = ?, origin = ?,
          pinned = ?, status = ?, evidence_json = ?,
          revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?
    `,
    nextCategory, nextDirectionKey, nextTitle, nextContent, nextOrigin,
    nextPinned, nextStatus, JSON.stringify(evidence),
    actorPersonId, now, existing.id, workspace.id);

    ensureProfileRow(database, workspace, now);
    database.run(`
      UPDATE project_memory_profiles SET revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ?
    `, actorPersonId, now, workspace.id);

    recordAudit(database, workspace.id, actorPersonId || actorLabel, 'project_memory.entry_updated', 'project_memory_entry', existing.id, {
      previousOrigin: existing.origin,
      nextOrigin,
      previousStatus: existing.status,
      nextStatus,
      pinned: Boolean(nextPinned),
      contentChanged
    }, now);
  });

  const entry = formatEntryRow(database.get('SELECT * FROM project_memory_entries WHERE id = ?', entryId));
  const memory = getProjectMemory(database, workspace.id);
  return { entry, memoryRevision: memory.memoryRevision, memoryHash: memory.memoryHash };
}

export function resetAutoEntry(database, workspaceId, entryId, { actorPersonId = null, actorLabel = null, revision } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const now = new Date().toISOString();

  database.transaction(() => {
    const existing = database.get(`
      SELECT * FROM project_memory_entries WHERE id = ? AND workspace_id = ?
    `, entryId, workspace.id);
    if (!existing) {
      throw new AppError('project_memory_entry_not_found', 'Запись памяти не найдена.', 404);
    }
    if (revision !== undefined && Number(revision) !== Number(existing.revision || 0)) {
      throw new AppError('project_memory_conflict', 'Запись памяти уже обновлена.', 409);
    }
    const evidence = parseJson(existing.evidence_json, {}) || {};
    const snap = evidence.autoExtracted;
    if (!snap || !snap.title || !snap.content) {
      throw new AppError('project_memory_no_auto_snapshot', 'Для этой записи нет сохранённого автонаблюдения.', 400);
    }

    database.run(`
      UPDATE project_memory_entries
      SET category = ?, direction_key = ?, title = ?, content = ?, origin = 'auto',
          status = 'active', revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?
    `,
    MEMORY_CATEGORIES.includes(snap.category) ? snap.category : existing.category,
    cleanSingleLine(snap.directionKey || '', 80),
    cleanSingleLine(snap.title, 240),
    cleanText(snap.content, 4000),
    actorPersonId, now, existing.id, workspace.id);

    ensureProfileRow(database, workspace, now);
    database.run(`
      UPDATE project_memory_profiles SET revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ?
    `, actorPersonId, now, workspace.id);

    recordAudit(database, workspace.id, actorPersonId || actorLabel, 'project_memory.entry_reset', 'project_memory_entry', existing.id, {
      restoredTitle: snap.title
    }, now);
  });

  const entry = formatEntryRow(database.get('SELECT * FROM project_memory_entries WHERE id = ?', entryId));
  const memory = getProjectMemory(database, workspace.id);
  return { entry, memoryRevision: memory.memoryRevision, memoryHash: memory.memoryHash };
}

export function deleteProjectMemoryEntry(database, workspaceId, entryId, { actorPersonId = null, actorLabel = null, revision } = {}) {
  const workspace = ensureWorkspace(database, workspaceId);
  const now = new Date().toISOString();

  database.transaction(() => {
    const existing = database.get(`
      SELECT * FROM project_memory_entries WHERE id = ? AND workspace_id = ?
    `, entryId, workspace.id);
    if (!existing) {
      throw new AppError('project_memory_entry_not_found', 'Запись памяти не найдена.', 404);
    }
    if (revision !== undefined && Number(revision) !== Number(existing.revision || 0)) {
      throw new AppError('project_memory_conflict', 'Запись памяти уже обновлена.', 409);
    }

    database.run('DELETE FROM project_memory_entries WHERE id = ? AND workspace_id = ?', existing.id, workspace.id);
    ensureProfileRow(database, workspace, now);
    database.run(`
      UPDATE project_memory_profiles SET revision = revision + 1, updated_by_person_id = ?, updated_at = ?
      WHERE workspace_id = ?
    `, actorPersonId, now, workspace.id);

    recordAudit(database, workspace.id, actorPersonId || actorLabel, 'project_memory.entry_deleted', 'project_memory_entry', existing.id, {
      title: existing.title, origin: existing.origin, category: existing.category
    }, now);
  });

  const memory = getProjectMemory(database, workspace.id);
  return { deletedId: entryId, memoryRevision: memory.memoryRevision, memoryHash: memory.memoryHash };
}

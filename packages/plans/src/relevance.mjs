import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { enqueueJob } from '../../storage/src/jobs.mjs';
import { loadLlmSettings } from '../../ai/src/llm-config-store.mjs';
import { isValidLlmEndpoint } from '../../ai/src/local-completion.mjs';
import { chunkSelectionCandidates, selectionHash, suggestPlanSelectionWithLlama } from '../../ai/src/plan-selection-task.mjs';
import { selectMemoryForTask } from '../../ai/src/project-memory.mjs';
import { assertPlanAccess } from './access.mjs';
import { syncMissingDateReview } from './corrections.mjs';
import { normalizeName, parseJson } from './shared.mjs';

function currentPlan(db, workspaceId, planId) {
  return db.get(`SELECT p.*, p.id AS plan_id, coalesce(r.generation, 0) AS relevance_generation,
      r.department AS relevance_department FROM plans p
    LEFT JOIN plan_relevance_runs r ON r.plan_id = p.id
    JOIN document_versions dv ON dv.id = p.source_document_version_id
    JOIN documents d ON d.id = dv.document_id AND d.workspace_id = p.workspace_id
    WHERE p.id = ? AND p.workspace_id = ? AND p.status = 'active' AND d.lifecycle_status = 'active'`, planId, workspaceId);
}

function departments(db, workspaceId) {
  return db.all(`SELECT name, short_name FROM organizational_units WHERE workspace_id = ?
    AND unit_kind = 'department' AND status = 'active'
    AND valid_from <= date('now') AND (valid_to IS NULL OR valid_to >= date('now'))`, workspaceId);
}

function defaultDepartment(db, plan, units) {
  if (plan.relevance_department) return plan.relevance_department;
  const workspace = db.get('SELECT name FROM workspaces WHERE id = ?', plan.workspace_id);
  if (/^кафедра\s+\S+/iu.test(workspace?.name)) return workspace.name;
  return units.length === 1 ? units[0].name : '';
}

function entries(db, planId, ids = null) {
  // A split row is represented once per resulting task. An unlinked row
  // remains independently reviewable even before materialization.
  const part = ids ? 'AND id IN (SELECT value FROM json_each(?))' : '';
  const args = ids ? [planId, JSON.stringify(ids)] : [planId];
  const items = db.all(`SELECT id, title, description, responsible_raw, responsible_person_id, status,
      department_relevance, advice_json AS relevance_json, updated_at, item_no,
      EXISTS (SELECT 1 FROM plan_item_assignments a WHERE a.plan_item_id = pi.id) AS linked
    FROM plan_items pi LEFT JOIN plan_item_relevance t ON t.plan_item_id = pi.id WHERE plan_id = ? AND (status <> 'cancelled' OR department_relevance = 'not_ours') ${part} ORDER BY pi.rowid`, ...args);
  const rows = db.all(`SELECT id, raw_text AS title, row_number AS item_no, department_relevance,
      advice_json AS relevance_json, 1 AS unlinked
    FROM plan_source_rows r LEFT JOIN plan_source_row_relevance t ON t.source_row_id = r.id WHERE plan_id = ? AND row_role <> 'header' ${part}
      AND NOT EXISTS (SELECT 1 FROM plan_source_row_items l WHERE l.source_row_id = r.id)
    ORDER BY row_number, r.rowid`, ...args);
  return [...items, ...rows.filter(r => !/^\s*(?:утверждаю|согласовано|план(?:\s+работы)?\s+(?:кафедр|факультет|университет|институт|на\s)|(?:на\s+)?20\d\d\s+(?:учебный\s+)?год)/iu.test(r.title))];
}

function candidate(plan, item) {
  return {
    planItemId: item.id, source: { title: item.title, plan_kind: plan.plan_kind },
    segments: [['item:title', item.title], ['item:responsible', item.responsible_raw],
      ['item:description', item.description], ['plan:title', plan.title]]
      .filter(([, text]) => text).map(([id, text]) => ({ id, text }))
  };
}

function classify(item, department, units) {
  const text = [item.title, item.description, item.responsible_raw].filter(Boolean).join(' ');
  const target = normalizeName(department).replace(/^кафедр[аы]\s+/u, '');
  const responsible = normalizeName(item.responsible_raw);
  const named = (unit, name) => [unit.name, unit.short_name].filter(Boolean)
    .some(s => normalizeName(s).replace(/^кафедр[аы]\s+/u, '') === name);
  const known = units.filter(unit => named(unit, target));
  const aliases = [target, ...known.flatMap(unit => [unit.name, unit.short_name])].filter(Boolean);
  const normalized = ` ${normalizeName(text)} `;
  const mentioned = aliases.some(alias => normalized.includes(` ${normalizeName(alias)} `));
  const all = /(?:все[мх]?|кажд(?:ой|ая))\s+кафедр/iu.test(text) && !/(?:кроме|кроме того|исключени|не\s+все)/iu.test(text);
  if (all || (mentioned && responsible === normalizeName(department))) {
    return { relevance: 'recommended', method: 'rules', reason: all ? 'Участвуют все кафедры.' : 'Кафедра указана исполнителем.' };
  }
  // Absence of a match never implies exclusion. Automatic exclusion requires
  // a single different known department or an explicit exemption in the source.
  if (!item.linked && !item.responsible_person_id && !mentioned && item.status === 'planned') {
    const other = responsible.replace(/^кафедр[аы]\s+/u, '');
    const foreign = units.filter(unit => named(unit, other));
    const exempt = /^участие кафедр не (?:требуется|предусмотрено)$/u.test(responsible);
    if (exempt || (target.length >= 3 && known.length === 1 && foreign.length === 1 && known[0] !== foreign[0]
      && !/кафедр|совместно|подразделени|соисполнител/iu.test([item.title, item.description].join(' ')))) {
      return { relevance: 'other', method: 'source', reason: 'Указано в графе ответственного.', quote: item.responsible_raw };
    }
  }
  return null;
}

function save(db, item, value, advice) {
  const table = item.unlinked ? 'plan_source_row_relevance' : 'plan_item_relevance';
  const key = item.unlinked ? 'source_row_id' : 'plan_item_id';
  db.run(`INSERT INTO ${table}(${key}, department_relevance, advice_json)
    VALUES (?, ?, ?) ON CONFLICT(${key}) DO UPDATE SET
      department_relevance = excluded.department_relevance, advice_json = excluded.advice_json`,
    item.id, value, JSON.stringify(advice));
}

function revision(item) {
  return selectionHash(JSON.stringify(item));
}

function modelSettings(config) {
  return { ...config, ...loadLlmSettings(config.dataDir, config) };
}
const targetOf = plan => plan.relevance_department || 'Кафедра без указанного названия. Участие конкретной кафедры требует проверки.';

export function enqueuePlanRelevance(db, { workspaceId, planId, config = {}, input = null }) {
  return db.transaction(() => {
    const plan = currentPlan(db, workspaceId, planId);
    if (!plan || (!input && (plan.relevance_generation || plan.plan_kind === 'personal'))) return;
    if (input && input.generation !== plan.relevance_generation) {
      throw new AppError('plan_relevance_changed', 'Отбор уже обновлён. Перечитайте план.', 409);
    }
    const units = departments(db, workspaceId);
    if (input && (typeof input.department !== 'string' || input.department.length > 500)) {
      throw new AppError('plan_department_invalid', 'Проверьте название кафедры.', 400);
    }
    const department = input ? input.department.trim() : defaultDepartment(db, plan, units);
    const generation = plan.relevance_generation + 1;
    db.run(`INSERT INTO plan_relevance_runs(plan_id,department,generation) VALUES (?,?,?)
      ON CONFLICT(plan_id) DO UPDATE SET department = excluded.department, generation = excluded.generation`,
    planId, department, generation);
    plan.relevance_department = department;
    const settings = modelSettings(config);
    const enabled = settings.llmEnabled && isValidLlmEndpoint(settings.llmEndpoint);
    const candidates = [], remaining = new Map();
    let visibilityChanged = false;
    for (const item of entries(db, planId)) {
      if (item.status === 'cancelled' || parseJson(item.relevance_json, null)?.method === 'manual') continue;
      const decision = classify(item, department, units);
      const hidden = decision?.method === 'source';
      visibilityChanged ||= hidden !== (item.department_relevance === 'not_ours');
      if (decision) {
        save(db, item, hidden ? 'not_ours' : null, decision);
      } else if (enabled) {
        remaining.set(item.id, item);
        candidates.push(candidate(plan, item));
      } else save(db, item, null, { method: 'disabled' });
    }
    if (enabled) {
      const projectMemory = selectMemoryForTask(db, workspaceId, {
        taskId: 'plan-department-selection-v1',
        query: targetOf(plan),
        text: plan.title || ''
      });
      const { chunks, skipped } = chunkSelectionCandidates(candidates, { department: targetOf(plan) }, settings, projectMemory);
      for (const id of skipped) save(db, remaining.get(id), null, { method: 'failed' });
      for (const chunk of chunks) {
        const ids = chunk.map(item => item.planItemId);
        const job = enqueueJob(db, {
          kind: 'classify_plan', priority: -10, maxAttempts: 1,
          idempotencyKey: `classify:${planId}:${generation}:${selectionHash(JSON.stringify(ids))}`,
          payload: { workspaceId, planId, generation, ids }
        });
        for (const id of ids) save(db, remaining.get(id), null, { method: 'pending', jobId: job.id });
      }
    }
    if (visibilityChanged) syncMissingDateReview(db, plan, new Date().toISOString(), 'department_relevance');
  });
}

export async function processPlanRelevanceJob(db, job, config, { fetchImpl = fetch } = {}) {
  const { workspaceId, planId, generation, ids } = JSON.parse(job.payload_json);
  const plan = currentPlan(db, workspaceId, planId);
  if (plan?.relevance_generation !== generation) return;
  const pending = () => entries(db, planId, ids).filter(item => parseJson(item.relevance_json, null)?.jobId === job.id);
  const batch = pending();
  if (!batch.length) return;
  const settings = modelSettings(config);
  const byId = new Map(batch.map(item => [item.id, revision(item)]));
  const candidates = batch.map(item => candidate(plan, item));
  const projectMemory = settings.llmEnabled && isValidLlmEndpoint(settings.llmEndpoint)
    ? selectMemoryForTask(db, workspaceId, {
        taskId: 'plan-department-selection-v1',
        query: targetOf(plan),
        text: batch.map(item => item.title).join('\n').slice(0, 800)
      })
    : null;
  const response = settings.llmEnabled && isValidLlmEndpoint(settings.llmEndpoint)
    ? await suggestPlanSelectionWithLlama({ candidates, department: targetOf(plan), config: settings, fetchImpl, projectMemory })
    : { status: 'disabled' };
  const results = new Map((response.items || []).map(item => [item.planItemId, item]));
  db.transaction(() => {
    const current = currentPlan(db, workspaceId, planId);
    if (current?.relevance_generation !== generation || current.title !== plan.title) return;
    if (job.locked_by && !db.get(`SELECT 1 FROM jobs WHERE id = ? AND status = 'running'
      AND locked_by = ? AND attempts = ? AND lease_until > ? AND payload_json = ?`,
    job.id, job.locked_by, job.attempts, new Date().toISOString(), job.payload_json)) return;
    for (const item of pending()) {
      const suggestion = results.get(item.id);
      if (byId.get(item.id) !== revision(item) || !suggestion || suggestion.segmentId.startsWith('plan:')) {
        save(db, item, null, { method: response.status === 'disabled' ? 'disabled' : 'failed' });
        continue;
      }
      const { relevance, quote, reason, method, segmentId } = suggestion;
      save(db, item, null, {
        relevance, quote, reason, method, segmentId, promptVersion: response.promptVersion,
        inputSha256: response.inputSha256, generation
      });
    }
  });
}

export function planRelevance(db, workspaceId, planId, context, method, input, config) {
  assertPlanAccess(db, workspaceId, context, planId, 'edit');
  const plan = currentPlan(db, workspaceId, planId);
  if (!plan) throw new AppError('plan_relevance_unavailable', 'Откройте действующий загруженный план.', 409);
  if (method === 'POST') enqueuePlanRelevance(db, { workspaceId, planId, input: input || {}, config });
  const stale = [];
  if (method === 'PATCH') {
    const changes = input?.changes;
    if (!Array.isArray(changes) || !changes.length || changes.length > 5000
      || changes.some(c => !c || typeof c.id !== 'string' || !['ours', 'not_ours'].includes(c.relevance))) {
      throw new AppError('plan_relevance_invalid', 'Выберите пункты плана.', 400);
    }
    db.transaction(() => {
      const existing = new Map(entries(db, planId, changes.map(c => c.id)).map(item => [item.id, item]));
      const now = new Date().toISOString();
      let visibilityChanged = false;
      for (const { id, relevance, revision: expected } of changes) {
        const item = existing.get(id);
        if (!item || revision(item) !== expected) { stale.push(id); continue; }
        existing.delete(id);
        if (item.department_relevance === relevance) continue;
        save(db, item, relevance, { method: 'manual' });
        visibilityChanged ||= !item.unlinked && (item.department_relevance === 'not_ours' || relevance === 'not_ours');
        db.run(`INSERT INTO audit_log (id,workspace_id,actor,action,subject_kind,subject_id,details_json,created_at)
          VALUES (?,?,?,'plan.relevance_changed',?,?,?,?)`, newId('audit'), workspaceId, context.personId || 'operator',
        item.unlinked ? 'plan_source_row' : 'plan_item', id,
        JSON.stringify({ planId, previous: item.department_relevance, relevance, advice: parseJson(item.relevance_json, null) }), now);
      }
      if (visibilityChanged) syncMissingDateReview(db, plan, now, 'department_relevance');
    });
  }
  return { ...readPlanRelevance(db, workspaceId, planId), stale };
}

function readPlanRelevance(db, workspaceId, planId) {
  const plan = currentPlan(db, workspaceId, planId);
  const rows = entries(db, planId);
  const pendingIds = new Set(db.all(`SELECT id FROM jobs WHERE kind = 'classify_plan'
    AND status IN ('queued','retry','running') AND json_extract(payload_json,'$.planId') = ?
    AND json_extract(payload_json,'$.generation') = ?`, planId, plan.relevance_generation).map(j => j.id));
  const items = rows.map(row => {
    let advice = parseJson(row.relevance_json, null);
    if (advice?.method === 'pending' && !pendingIds.has(advice.jobId)) advice = { method: 'failed' };
    return { id: row.id, title: row.title, number: row.item_no, responsible: row.responsible_raw,
      relevance: row.department_relevance, revision: revision(row), advice };
  });
  return { department: plan.relevance_department ?? defaultDepartment(db, plan, departments(db, workspaceId)),
    generation: plan.relevance_generation, items };
}

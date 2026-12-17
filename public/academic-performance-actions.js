import {
  $ap,
  academicApi,
  academicState,
  closeDetails,
  currentPeriodRuns,
  esc,
  pageStatus,
  pageError,
  selectedRun,
  selectedTotalRuns
} from './academic-performance-state.js';
import { renderGradeDetails } from './academic-performance-cells.js';
import { renderAcademicPerformance, renderAcademicTotals } from './academic-performance-view.js';

function totalPeriodKey(run = selectedRun()) {
  return run ? `${run.academic_year}:${Number(run.semester)}` : null;
}

export function syncAcademicTotalSelection({ reset = false } = {}) {
  const key = totalPeriodKey();
  const available = currentPeriodRuns().map((item) => item.id);
  if (!key || !available.length) {
    academicState.totalsPeriodKey = key;
    academicState.selectedTotalIds = [];
    academicState.totals = null;
    return;
  }
  const previous = academicState.totalsPeriodKey === key && !reset
    ? academicState.selectedTotalIds.filter((id) => available.includes(id))
    : [];
  academicState.totalsPeriodKey = key;
  academicState.selectedTotalIds = previous.length ? previous : available;
}

export async function refreshAcademicTotals() {
  const request = ++academicState.totalsRequest;
  const runs = selectedTotalRuns();
  if (!runs.length) {
    academicState.totalsLoading = false;
    academicState.totals = null;
    renderAcademicTotals();
    return;
  }
  academicState.totalsLoading = true;
  renderAcademicTotals();
  try {
    const query = new URLSearchParams({ importIds: runs.map((item) => item.id).join(',') });
    const payload = await academicApi(`/api/academic-performance/totals?${query}`);
    if (request === academicState.totalsRequest) academicState.totals = payload;
  } catch (error) {
    if (request === academicState.totalsRequest) {
      academicState.totals = null;
      pageError(error.message);
    }
  } finally {
    if (request === academicState.totalsRequest) {
      academicState.totalsLoading = false;
      renderAcademicTotals();
    }
  }
}

export async function refreshAcademicPerformance(preferredId = null) {
  const request = ++academicState.listRequest;
  pageError('');
  try {
    const suffix = academicState.includeHistory ? '?includeHistory=1' : '';
    const payload = await academicApi(`/api/academic-performance${suffix}`);
    if (request !== academicState.listRequest) return;
    academicState.items = payload.items || [];
    academicState.hierarchy = payload.hierarchy || [];
    const candidate = preferredId || academicState.selectedId;
    academicState.selectedId = academicState.items.some((item) => item.id === candidate)
      ? candidate
      : academicState.hierarchy[0]?.semesters?.[0]?.groups?.[0]?.importId || null;
    syncAcademicTotalSelection();
    renderAcademicPerformance();
    await refreshAcademicTotals();
  } catch (error) {
    if (request === academicState.listRequest) pageError(error.message);
  }
}

export async function selectAcademicRun(importId) {
  if (!academicState.items.some((item) => item.id === importId)) return;
  pageStatus('');
  academicState.selectedId = importId;
  syncAcademicTotalSelection();
  renderAcademicPerformance();
  $ap('.academic-summary-head')?.scrollIntoView({ block: 'nearest' });
  await refreshAcademicTotals();
}

export async function setAcademicTotalSelection(importId, selected) {
  const available = new Set(currentPeriodRuns().map((item) => item.id));
  if (!available.has(importId)) return;
  const next = new Set(academicState.selectedTotalIds.filter((id) => available.has(id)));
  if (selected) next.add(importId);
  else next.delete(importId);
  academicState.selectedTotalIds = [...next];
  await refreshAcademicTotals();
}

export async function openAcademicDetails(disciplineId) {
  const run = selectedRun();
  if (!run) return;
  const target = $ap('[data-academic-details]');
  const request = ++academicState.detailsRequest;
  target.returnFocus = document.activeElement;
  target.innerHTML = '<div class="academic-empty" role="status"><span>Загружаем оценки…</span></div>';
  target.classList.remove('hidden');
  $ap('[data-academic-backdrop]')?.classList.remove('hidden');
  document.body.classList.add('academic-modal-open');
  try {
    const data = await academicApi(`/api/academic-performance/${encodeURIComponent(run.id)}/disciplines/${encodeURIComponent(disciplineId)}`);
    if (request !== academicState.detailsRequest) return;
    renderGradeDetails(target, data.run, data, async next => {
      if (!next.is_current) {
        if (request === academicState.detailsRequest) closeDetails();
        academicState.includeHistory = true;
        await refreshAcademicPerformance(next.id);
        pageStatus('Такая версия уже есть в истории. Её можно вернуть.');
        return;
      }
      if (request !== academicState.detailsRequest) {
        await refreshAcademicPerformance(selectedRun()?.id === run.id ? next.id : null);
        return;
      }
      closeDetails();
      const closed = academicState.detailsRequest;
      await refreshAcademicPerformance(next.id);
      if (closed === academicState.detailsRequest && selectedRun()?.id === next.id) await openAcademicDetails(disciplineId);
    });
  } catch (error) {
    if (request !== academicState.detailsRequest) return;
    target.innerHTML = `<header class="academic-modal-head"><h3 id="academic-details-title">Ошибка</h3>
      <button class="icon-button" aria-label="Закрыть" type="button" data-academic-details-close>×</button></header>
      <div class="academic-modal-body"><p class="academic-inline-error" role="alert">${esc(error.message)}</p></div>`;
  }
}

export async function changeAcademicLifecycle(action, id = academicState.selectedId) {
  if (!id || academicState.transition) return;
  const run = academicState.items.find(item => item.id === id);
  if (run && !run.canManage) return;
  pageError('');
  const restore = action === 'restore';
  const description = run ? `Группа ${run.group_code} · ${run.discipline_name || run.source_name}` : 'Ведомость';
  if (action === 'delete' && !window.confirm(`${description}\nУдалить ведомость? Её можно будет вернуть из истории.`)) return;
  const replaceCurrent = restore && run?.restoreWillReplace;
  if (replaceCurrent && !window.confirm(`${description}\nУже есть актуальная ведомость. Заменить её? Предыдущая версия останется в истории.`)) return;
  academicState.transition = id;
  try {
    const result = await academicApi(`/api/academic-performance/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(replaceCurrent ? { replaceCurrent } : {})
    });
    if (restore) academicState.includeHistory = false;
    if (academicState.selectedId === id) academicState.selectedId = null;
    academicState.totalsPeriodKey = null;
    await refreshAcademicPerformance(restore ? result.id : null);
    const status = { restore: 'Ведомость восстановлена.', archive: 'Ведомость перемещена в архив.', delete: 'Ведомость удалена.' };
    pageStatus(status[action], restore ? null : id);
  } catch (error) {
    if (error.code === 'academic_restore_conflict') {
      academicState.includeHistory = true;
      await refreshAcademicPerformance(id);
    }
    pageError(error.message);
  } finally {
    academicState.transition = null;
  }
}

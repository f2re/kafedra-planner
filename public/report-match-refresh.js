const escape = value => String(value ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#039;');

function matchReasons(match) {
  const reasons = new Map((Array.isArray(match.reasons) ? match.reasons : []).map(item => [item.code, item.value]));
  const hints = [];
  if (reasons.get('directive_number')) hints.push('Основание № ' + reasons.get('directive_number'));
  if (reasons.has('executor')) hints.push('Совпадает исполнитель');
  if (reasons.has('text_overlap')) hints.push('Похожая формулировка');
  return hints;
}

// A score is a ranking signal, not a calibrated probability of a correct match.
function prominent(match) {
  return match.score >= 0.5 && matchReasons(match).length >= 2;
}

function card(match, inDocument) {
  const summary = match.result_summary && match.result_state !== 'unknown'
    ? '<p class="match-quote">Из документа · «' + escape(match.result_summary) + '»</p>' : '';
  const reasons = matchReasons(match);
  if (match.due_date) reasons.push('Срок ' + match.due_date.split('-').reverse().join('.'));
  return `<article class="report-match-card" data-report-match="${escape(match.id)}">
    <div>
      ${inDocument ? '' : `<button class="text-button" type="button" data-inspector-document="${escape(match.document_id)}">${escape(match.document_title)}</button>`}
      <button class="text-button match-assignment" type="button" data-work-kind="assignment" data-work-id="${escape(match.assignment_id)}">${escape(match.assignment_title)}</button>
      <small>${escape(reasons.join(' · '))}</small>${summary}
    </div>
    <div class="report-match-actions">
      <button class="primary-button" type="button" data-match-action="accept">Приложить</button>
      <button class="quiet-button" type="button" data-match-action="reject">Не относится</button>
    </div>
    <span role="alert"></span>
  </article>`;
}

async function suggestions(documentId) {
  const query = new URLSearchParams({ status: 'suggested', limit: '50' });
  if (documentId) query.set('documentId', documentId);
  const response = await fetch('/api/report-matches?' + query);
  if (!response.ok) throw new Error('Не удалось получить подсказки.');
  return (await response.json()).items;
}

let revision = 0;
function render(panel, items, message = '') {
  const inDocument = !!panel.dataset.reportDocument;
  const top = items.filter(prominent).slice(0, 2);
  const more = items.filter(item => !top.includes(item));
  const expanded = panel.querySelector('details')?.open;
  panel.hidden = !items.length && !message;
  panel.innerHTML = `<div role="status" tabindex="-1">${escape(message)}</div>`;
  if (items.length) {
    const title = inDocument ? 'Возможные поручения' : 'Материалы к поручениям';
    const heading = `<div class="rail-head"><strong>${title}</strong><span class="count-pill">${items.length}</span></div>`;
    const help = '<p>Приложенный документ не закрывает задачу.</p>';
    panel.insertAdjacentHTML('beforeend', `${top.length ? heading + help : ''}
      ${top.map(item => card(item, inDocument)).join('')}
      ${more.length ? `<details ${expanded ? 'open' : ''}><summary>${top.length ? 'Другие совпадения' : title} · ${more.length}</summary>
        ${top.length ? '' : help}
        ${more.map(item => card(item, inDocument)).join('')}</details>` : ''}`);
  }
  panel.onclick = async event => {
    const button = event.target.closest('[data-match-action]');
    if (!button || panel.hasAttribute('aria-busy')) return;
    const row = button.closest('[data-report-match]');
    const id = row.dataset.reportMatch;
    const action = button.dataset.matchAction;
    revision++;
    panel.setAttribute('aria-busy', 'true');
    for (const control of panel.querySelectorAll('[data-match-action]')) control.disabled = true;
    const error = row.querySelector('[role="alert"]');
    error.textContent = '';
    try {
      const response = await fetch('/api/report-matches/' + encodeURIComponent(id) + '/' + action, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error?.message || 'Не удалось сохранить выбор.');
      }
      if (!row.isConnected) return;
      revision++;
      const message = action === 'accept' ? 'Документ приложен. Статус задачи не изменился.' : 'Предложение отклонено.';
      render(panel, items.filter(item => item.id !== id), message);
      panel.querySelector('[role="status"]').focus({ preventScroll: true });
      window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
    } catch (exception) {
      error.textContent = exception.message + ' Повторите действие.';
    } finally {
      panel.removeAttribute('aria-busy');
      for (const control of panel.querySelectorAll('[data-match-action]')) control.disabled = false;
    }
  };
}

export function installReportMatches(heading) {
  if (!heading) return;
  const panel = document.createElement('section');
  panel.id = 'report-match-panel';
  panel.className = 'report-match-panel';
  panel.hidden = true;
  heading.after(panel);

  async function refresh() {
    if (!heading.closest('[data-view-panel="work"].active') || heading.closest('[hidden]') || panel.hasAttribute('aria-busy')) return;
    const auth = window.kafedraAuthContext;
    if (!auth || (auth.authEnabled && !auth.authenticated)) return;
    const request = ++revision;
    try {
      const items = await suggestions();
      if (request !== revision) return;
      render(panel, items);
    } catch {
      if (request !== revision) return;
      panel.hidden = false;
      panel.innerHTML = '<span role="status">Подсказки к поручениям недоступны.</span> <button type="button" class="text-button">Повторить</button>';
      panel.querySelector('button').onclick = refresh;
    }
  }

  document.addEventListener('click', event => {
    if (event.target.closest('[data-view="work"], #work-all')) queueMicrotask(refresh);
  }, true);
  window.addEventListener('kafedra-auth-changed', () => {
    revision++;
    panel.replaceChildren();
    panel.hidden = true;
    refresh();
  });
  for (const name of ['kafedra:work-updated', 'kafedra:lifecycle-changed', 'directive-point-changed']) {
    window.addEventListener(name, refresh);
  }
  window.refreshReportMatches = refresh;
}

export async function openReportSuggestions(documentId, canNavigate, open) {
  const items = await suggestions(documentId).catch(() => []);
  if (!items.some(prominent) || !canNavigate()) return false;
  await open(documentId, null, { items, canNavigate });
  return true;
}

export async function showDocumentSuggestions(preview, source, initial) {
  if (!preview || source.lifecycle_status !== 'active' || !['processed', 'needs_review'].includes(source.processing_status)) return;
  if (['directive', 'order', 'decree', 'department_protocol', 'academic_performance', 'plan_template'].includes(source.document_type)) return;
  const matches = initial ?? await suggestions(source.id).catch(() => []);
  const current = matches.filter(item => item.document_version_id === source.current_version_id);
  if (!preview.isConnected || preview.closest('.hidden') || !current.length) return;
  const panel = document.createElement('section');
  panel.dataset.reportDocument = source.id;
  panel.className = 'report-match-panel';
  preview.before(panel);
  render(panel, current);
}

function releaseInspectorBackdrop() {
  const inspector = document.querySelector('#ux-inspector');
  const openSheet = document.querySelector('.sheet:not(.hidden)');
  if (!inspector?.classList.contains('hidden') || openSheet) return;
  document.querySelector('#sheet-backdrop')?.classList.add('hidden');
  document.body.style.overflow = '';
}

document.addEventListener('click', (event) => {
  if (event.target.closest('#ux-inspector-close')) setTimeout(releaseInspectorBackdrop, 0);
}, true);

import { batchUploadMessage, readUpload, uploadSource } from './upload-feedback.js';

let uploadSequence = 0;
let interaction = 0;
let pendingDocument = null;
let progressTimer;

function cancelAutomaticOpen() {
  pendingDocument = null;
  interaction += 1;
}

window.addEventListener('kafedra:view-changed', cancelAutomaticOpen);
window.addEventListener('kafedra-auth-changed', cancelAutomaticOpen);
document.addEventListener('pointerdown', cancelAutomaticOpen, true);
document.addEventListener('keydown', cancelAutomaticOpen, true);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelAutomaticOpen();
});

// Follow the existing document list refresh, including its background processing poll.
window.addEventListener('kafedra:documents-loaded', async event => {
  const pending = pendingDocument;
  if (!pending?.id || pending.reading) return;
  const item = event.detail.items.find(row => row.id === pending.id);
  if (!item || Date.now() > pending.until) return cancelAutomaticOpen();
  if (['queued', 'extracting'].includes(item.processing_status)) return;
  if (item.lifecycle_status !== 'active' || item.version_id !== pending.versionId ||
      !['processed', 'needs_review'].includes(item.processing_status)) return cancelAutomaticOpen();
  pending.reading = true;
  const canNavigate = () => pending === pendingDocument && !document.hidden && Date.now() <= pending.until &&
    Boolean(document.querySelector('[data-view-panel="documents"].active'));
  try {
    const detail = await readUpload(pending.id);
    if (!canNavigate() || detail.current_version_id !== pending.versionId ||
        detail.lifecycle_status !== 'active' || !['processed', 'needs_review'].includes(detail.processing_status)) return;
    await window.kafedraOpenUploadResult(detail, { automatic: true, canNavigate });
  } catch (error) {
    if (canNavigate()) showUploadToast(error.message);
  } finally {
    if (pending === pendingDocument) cancelAutomaticOpen();
  }
});

function showUploadToast(message) {
  const element = document.querySelector('#toast');
  if (!element) return;
  element.textContent = message;
  element.classList.remove('hidden');
  clearTimeout(showUploadToast.timer);
  showUploadToast.timer = setTimeout(() => element.classList.add('hidden'), 4200);
}

let results = [];
let resultScope;
const statusLabels = {
  queued: 'Сохранён, в очереди', extracting: 'Сохранён, идёт обработка', processed: 'Готово',
  needs_review: 'Нужна проверка', failed: 'Сохранён, обработка не удалась'
};

// Persist only opaque IDs. Names and access are refreshed from the authorized document list.
function scopeKey() {
  const auth = window.kafedraAuthContext;
  if (!auth || (auth.authEnabled && !auth.authenticated)) return null;
  return JSON.stringify(['document-batch', auth.user?.workspaceId || auth.workspaceId, auth.user?.id]);
}

function restoreResults() {
  const key = scopeKey();
  if (key === resultScope) return;
  resultScope = key;
  results = [];
  try {
    if (key) results = JSON.parse(sessionStorage.getItem(key) || '[]')
      .filter(id => typeof id === 'string').map(id => ({ id }));
  } catch { /* The list also works in memory if session storage is disabled. */ }
  renderResults();
}

function rememberResults() {
  if (!resultScope) return;
  try {
    const ids = results.map(row => row.id).filter(Boolean);
    if (ids.length) sessionStorage.setItem(resultScope, JSON.stringify(ids));
    else sessionStorage.removeItem(resultScope);
  } catch { /* Keep in-memory results. */ }
}

function resultButton(title, action) {
  const button = document.createElement('button');
  button.className = 'text-button';
  button.type = 'button';
  button.textContent = title;
  button.onclick = async () => {
    button.disabled = true;
    try { await action(); }
    catch (error) { showUploadToast(error.message); }
    finally { button.disabled = false; }
  };
  return button;
}

async function openResult(row) {
  const sequence = ++interaction;
  const canNavigate = () => sequence === interaction && results.includes(row) &&
    Boolean(document.querySelector('[data-view-panel="documents"].active'));
  const item = await readUpload(row.id);
  if (canNavigate()) await window.kafedraOpenUploadResult(item, { canNavigate });
}

function renderResults() {
  let panel = document.querySelector('[data-upload-results]');
  const rows = results.filter(row => row.name);
  if (!rows.length) return panel?.remove();
  if (!panel) {
    panel = document.createElement('section');
    panel.dataset.uploadResults = '';
    panel.className = 'surface-panel';
    panel.setAttribute('aria-label', 'Результаты загрузки');
    panel.style.padding = '1rem';
    panel.style.marginBottom = '1rem';
    panel.style.overflowWrap = 'anywhere';
    document.querySelector('#documents-table')?.parentElement.before(panel);
  }
  const heading = document.createElement('strong');
  heading.textContent = 'Результаты загрузки · ' + rows.length;
  panel.replaceChildren(heading);
  if (rows.length > 1) {
    const ready = rows.filter(row => !row.busy && !row.error && row.status === 'processed').length;
    const questions = rows.filter(row => !row.busy && !row.error && row.status === 'needs_review');
    const errors = rows.filter(row => !row.busy && (row.error || row.status === 'failed')).length;
    const pending = rows.length - ready - questions.length - errors;
    const summary = [
      ready && 'Готово ' + ready, questions.length && 'Нужна проверка ' + questions.length,
      errors && 'Ошибок ' + errors, pending && 'В работе ' + pending
    ].filter(Boolean);
    panel.append(' · ' + summary.join(' · '));
    if (questions.length) panel.append(' ', resultButton('К первому вопросу', () => openResult(questions[0])));
  }
  if (!rows.some(row => row.busy)) panel.append(' ', resultButton('Скрыть', () => {
    results = [];
    rememberResults();
    renderResults();
  }));
  for (const row of rows) {
    const line = document.createElement('div');
    line.style.marginTop = '.5rem';
    const state = row.busy ? 'Отправляем…' : row.error || statusLabels[row.status] || 'Сохранён';
    line.textContent = row.name + ' — ' + state + ' ';
    if (!row.busy && row.id) {
      line.append(resultButton(row.status === 'needs_review' ? 'Проверить' : 'Открыть', () => openResult(row)));
    }
    if (!row.busy && (row.file || row.status === 'failed')) {
      line.append(' ', resultButton('Повторить', async () => {
        await sendRow(row);
        if (results.includes(row) && row.id && document.querySelector('[data-view-panel="documents"].active')) {
          window.kafedraSetView?.('documents');
        }
      }));
    }
    panel.append(line);
  }
}

async function sendRow(row) {
  row.busy = true;
  row.error = '';
  renderResults();
  try {
    if (row.id) {
      const response = await fetch('/api/documents/' + encodeURIComponent(row.id) + '/reprocess', { method: 'POST' });
      if (!response.ok) throw new Error((await response.json()).error?.message || 'Не удалось повторить обработку.');
    } else {
      const accepted = await uploadSource(row.file, row.type);
      row.id = accepted.documentId;
      row.versionId = accepted.versionId;
      row.file = null;
    }
    row.status = 'queued';
    rememberResults();
  } catch (error) {
    row.error = (row.id ? 'Сохранён. ' : 'Загрузка не подтверждена. ') + error.message;
  } finally {
    row.busy = false;
    renderResults();
  }
}

window.addEventListener('kafedra-auth-changed', restoreResults);
window.addEventListener('kafedra:documents-loaded', event => {
  restoreResults();
  const byId = new Map(event.detail.items.map(item => [item.id, item]));
  let changed = false;
  for (const row of results) {
    const item = byId.get(row.id);
    if (!item || row.busy) continue;
    if (!row.name || row.status !== item.processing_status) changed = true;
    row.name ||= item.original_name;
    row.status = item.processing_status;
  }
  if (changed) renderResults();
  if (results.length && results.every(row => !row.busy &&
      (row.error || ['processed', 'needs_review', 'failed'].includes(row.status)))) {
    clearTimeout(progressTimer);
    document.querySelector('#upload-progress')?.classList.add('hidden');
  }
});

export async function uploadDocuments(files, type = 'auto') {
  if (!files.length) return;
  const progress = document.querySelector('#upload-progress');
  if (!progress) return;
  window.kafedraLifecycle?.beginDocumentUpload();
  await window.kafedraAuthReady;
  restoreResults();
  const batch = files.map(file => ({ file, name: file.name, type, busy: true }));
  results.push(...batch);
  const sequence = ++uploadSequence;
  clearTimeout(progressTimer);
  pendingDocument = files.length === 1 ? { id: null } : null;
  progress.classList.remove('hidden');
  let saved = 0;
  let errors = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (sequence === uploadSequence) progress.textContent = `Загрузка ${index + 1} из ${files.length}: ${file.name}`;
    const row = batch[index];
    if (!results.includes(row)) return;
    await sendRow(row);
    if (!results.includes(row)) return;
    if (row.id) saved += 1;
    else errors += 1;
  }
  if (sequence !== uploadSequence) return;
  progress.textContent = batchUploadMessage({ saved, errors });
  progressTimer = setTimeout(() => progress.classList.add('hidden'), 5000);
  if (saved > 0 && document.querySelector('[data-view-panel="documents"].active')) {
    const mayOpen = Boolean(pendingDocument);
    window.kafedraSetView?.('documents');
    if (mayOpen) pendingDocument = { id: batch[0].id, versionId: batch[0].versionId, until: Date.now() + 60_000 };
  }
  return saved;
}

document.addEventListener('change', (event) => {
  const input = event.target.closest?.('#file-input');
  if (!input) return;
  event.stopImmediatePropagation();
  const files = [...(input.files || [])];
  input.value = '';
  uploadDocuments(files).catch((error) => showUploadToast(error.message || 'Не удалось загрузить документы.'));
}, { capture: true });

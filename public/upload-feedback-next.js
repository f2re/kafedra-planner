import { batchUploadMessage } from './upload-feedback.js';

let uploadSequence = 0;
let pendingDocument = null;
let progressTimer;

function cancelAutomaticOpen() {
  pendingDocument = null;
}

window.addEventListener('kafedra:view-changed', cancelAutomaticOpen);
window.addEventListener('kafedra-auth-changed', cancelAutomaticOpen);
document.addEventListener('pointerdown', cancelAutomaticOpen, true);
document.addEventListener('keydown', cancelAutomaticOpen, true);

// Follow the existing document list refresh, including its background processing poll.
window.addEventListener('kafedra:documents-loaded', event => {
  if (!pendingDocument?.id) return;
  const item = event.detail.items.find(row => row.id === pendingDocument.id);
  if (!item || Date.now() > pendingDocument.until) return cancelAutomaticOpen();
  if (['queued', 'extracting'].includes(item.processing_status)) return;
  cancelAutomaticOpen();
  if (item.document_type === 'academic_performance' && item.lifecycle_status === 'active' &&
      ['processed', 'needs_review'].includes(item.processing_status) &&
      document.querySelector('[data-view-panel="documents"].active')) {
    window.kafedraAcademicPerformance?.openDocument(item.id, item.original_name);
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

async function uploadDocuments(input) {
  const files = [...(input.files || [])];
  input.value = '';
  if (!files.length) return;
  const progress = document.querySelector('#upload-progress');
  if (!progress) return;
  const sequence = ++uploadSequence;
  clearTimeout(progressTimer);
  pendingDocument = files.length === 1 ? { id: null } : null;
  let documentId;
  progress.classList.remove('hidden');
  let saved = 0;
  let errors = 0;
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (sequence === uploadSequence) progress.textContent = `Загрузка ${index + 1} из ${files.length}: ${file.name}`;
    try {
      const response = await window.fetch('/api/documents', {
        method: 'POST',
        headers: {
          'content-type': file.type || 'application/octet-stream',
          'x-file-name': encodeURIComponent(file.name),
          'idempotency-key': `${file.name}:${file.size}:${file.lastModified}`
        },
        body: file
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
      saved += 1;
      documentId = data.documentId;
    } catch (error) {
      errors += 1;
      showUploadToast(`${file.name}: ${error.message}`);
    }
  }
  if (sequence !== uploadSequence) return;
  progress.textContent = batchUploadMessage({ saved, errors });
  progressTimer = setTimeout(() => progress.classList.add('hidden'), 5000);
  if (saved > 0 && document.querySelector('[data-view-panel="documents"].active')) {
    const mayOpen = Boolean(pendingDocument);
    window.kafedraSetView?.('documents');
    if (mayOpen && documentId) pendingDocument = { id: documentId, until: Date.now() + 60_000 };
  }
}

document.addEventListener('change', (event) => {
  const input = event.target.closest?.('#file-input');
  if (!input) return;
  event.stopImmediatePropagation();
  uploadDocuments(input).catch((error) => showUploadToast(error.message || 'Не удалось загрузить документы.'));
}, { capture: true });

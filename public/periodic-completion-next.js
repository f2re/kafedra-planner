import { periodicPanelKey } from './dom-stability.js';

function currentPersonId() {
  return window.kafedraAuthContext?.user?.person?.id
    || window.kafedraAuthContext?.user?.account?.person_id
    || null;
}

function canTransition(task) {
  const auth = window.kafedraAuthContext;
  if (!auth?.authEnabled) return true;
  if (['admin', 'manager'].includes(auth.role)) return true;
  return Boolean(currentPersonId() && [task?.owner_person_id, task?.manager_person_id].includes(currentPersonId()));
}

async function api(path, options = {}) {
  const response = await window.fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Ошибка HTTP ${response.status}`);
    error.code = data?.error?.code || null;
    throw error;
  }
  return data;
}

export function renderPeriodicAction(body, selectedTask) {
  if (!body || body.dataset.periodicCard !== selectedTask.id) return;
  const existing = body.querySelector('.periodic-completion-panel');
  if (!canTransition(selectedTask) || selectedTask.status === 'cancelled') {
    existing?.remove();
    return;
  }
  const key = periodicPanelKey(selectedTask);
  if (existing?.dataset.periodicCompletionKey === key) return;
  existing?.remove();
  const completed = selectedTask.status === 'completed';
  const panel = document.createElement('div');
  panel.className = 'periodic-completion-panel';
  panel.dataset.periodicCompletionPanel = selectedTask.id;
  panel.dataset.periodicCompletionKey = key;
  panel.innerHTML = `
    <span>${completed ? 'Задача выполнена. При необходимости её можно снова открыть.' : 'Файл и комментарий не обязательны.'}</span>
    <button class="${completed ? 'secondary-button' : 'primary-button'}" type="button" data-periodic-transition="${completed ? 'reopen' : 'complete'}" data-periodic-id="${selectedTask.id}">${completed ? 'Вернуть в работу' : 'Выполнено'}</button>
  `;
  const firstPanel = body.querySelector('.assignment-progress-panel,.work-responsibility,.assignment-evidence-panel');
  const anchor = firstPanel || body.querySelector('[data-periodic-edit-form]');
  if (anchor) anchor.before(panel); else body.append(panel);
}

async function transition(button) {
  if (button.disabled) return;
  const id = button.dataset.periodicId;
  const card = button.closest('[data-periodic-card]');
  if (!card || card.dataset.periodicCard !== id || card.closest('.hidden')) return;
  const action = button.dataset.periodicTransition;
  button.disabled = true;
  const previous = button.textContent;
  button.textContent = action === 'complete' ? 'Сохраняется…' : 'Возвращается…';
  try {
    const task = await api(`/api/periodic-tasks/${encodeURIComponent(id)}/transition`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action })
    });
    if (card.isConnected && card.contains(button) && task.id === id) {
      const select = card.querySelector('[data-periodic-edit-form] select[name="status"]');
      if (select) select.value = task.status;
      renderPeriodicAction(card, task);
    }
    window.dispatchEvent(new CustomEvent('kafedra:work-updated'));
    window.dispatchEvent(new CustomEvent('kafedra:periodic-task-transitioned', {
      detail: { taskId: id, status: task.status }
    }));
  } catch (error) {
    button.disabled = false;
    button.textContent = previous;
    const toast = document.querySelector('#toast');
    if (toast) {
      toast.textContent = error.message;
      toast.classList.remove('hidden');
    }
  }
}

document.addEventListener('click', (event) => {
  const transitionButton = event.target.closest('[data-periodic-transition]');
  if (transitionButton) {
    event.preventDefault();
    event.stopPropagation();
    transition(transitionButton);
    return;
  }
}, true);

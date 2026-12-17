import { meetingApi, escMeeting } from './meetings-state.js';

let view = 'active';
let year = null;
let notice = '';
const pending = new Set();

export function protocolImportView() { return view; }
export function resetProtocolImportView() { view = 'active'; notice = ''; }
export function protocolImportIsArchived(item) { return ['archived', 'deleted'].includes(item.lifecycle_status); }
export function selectProtocolImportItems(items, selectedYear) {
  if (year !== selectedYear) { year = selectedYear; resetProtocolImportView(); }
  return items.filter((item) => (item.lifecycle_status || 'active') === view);
}
export function archivedUploadNotice(item) {
  notice = item.lifecycle_status === 'deleted'
    ? 'Файл в корзине. Откройте «Корзина» и восстановите его.'
    : 'Файл уже сохранён в архиве. Откройте «Архив» и восстановите его.';
}

export function renderProtocolImportLifecycle(root, allItems, visibleItems, { render, refresh, dismissLocal }) {
  if (!document.getElementById('protocol-import-lifecycle-styles')) {
    const link = document.createElement('link');
    link.id = 'protocol-import-lifecycle-styles';
    link.rel = 'stylesheet';
    link.href = '/protocol-import-lifecycle.css';
    document.head.append(link);
  }
  const archived = allItems.filter(item => item.lifecycle_status === 'archived').length;
  const deleted = allItems.filter(item => item.lifecycle_status === 'deleted').length;
  const bar = document.createElement('div');
  bar.className = 'protocol-batch-bar';
  bar.innerHTML = `<button class="secondary-button" type="button" data-protocol-archive-view>${view === 'archived' ? 'К загрузкам' : `Архив (${archived})`}</button>
    <button class="secondary-button" type="button" data-protocol-trash-view>${view === 'deleted' ? 'К загрузкам' : `Корзина (${deleted})`}</button>
    <button class="secondary-button" type="button" data-protocol-folder-sync title="Синхронизация с сетевыми и локальными папками">📁 Папки</button>
    <span class="protocol-batch-notice" role="status">${escMeeting(notice)}</span>`;
  root.prepend(bar);
  bar.querySelector('[data-protocol-archive-view]').addEventListener('click', () => {
    view = view === 'archived' ? 'active' : 'archived';
    notice = '';
    render();
  });
  bar.querySelector('[data-protocol-trash-view]').addEventListener('click', () => {
    view = view === 'deleted' ? 'active' : 'deleted';
    notice = '';
    render();
  });
  bar.querySelector('[data-protocol-folder-sync]').addEventListener('click', async () => {
    const { openFolderSyncDialog } = await import('./folder-sync.js');
    openFolderSyncDialog({ onUpdated: refresh, defaultType: 'protocol' });
  });
  root.querySelectorAll('[data-protocol-import-item]').forEach((row, index) => {
    const item = visibleItems[index];
    if (!item) return;
    const archivedItem = protocolImportIsArchived(item);
    if (archivedItem) row.querySelector('.protocol-import-state').textContent = item.lifecycle_status === 'deleted' ? 'В корзине' : 'В архиве';
    const saved = Boolean(item.document_id);
    if (saved ? !item.canManage : item.state !== 'failed') return;

    function addAction(action, label) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'link-button';
      button.dataset[action === 'delete' ? 'protocolDelete' : 'protocolCleanup'] = saved ? item.document_id : item.id;
      button.textContent = label;
      button.disabled = pending.has(item.document_id);
      button.addEventListener('click', () => change(action));
      row.querySelector('.protocol-import-actions').append(button);
    }

    async function change(action) {
      if (!saved) { dismissLocal(item.id); render(); return; }
      if (pending.has(item.document_id)) return;
      const target = action === 'delete' ? 'в корзину' : 'в архив';
      const next = { archive: 'archived', restore: 'active', delete: 'deleted' }[action];
      if (action !== 'restore' && !window.confirm(`Убрать файл «${item.original_name || item.title || 'Протокол'}» ${target}?\n\nИсходник, история, заседания и решения сохранятся. Файл можно восстановить.`)) return;
      pending.add(item.document_id);
      notice = action === 'restore' ? 'Восстанавливаем файл…' : `Переносим ${target}…`;
      render();
      let changed = false;
      try {
        await meetingApi(`/api/documents/${encodeURIComponent(item.document_id)}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedStatus: item.lifecycle_status || 'active' })
        });
        item.lifecycle_status = next;
        notice = action === 'restore' ? 'Файл восстановлен. Он доступен в загрузках.' : `Файл перемещён ${target}.`;
        changed = true;
        window.dispatchEvent(new Event('kafedra:lifecycle-changed'));
      } catch (error) {
        notice = error.message || 'Не удалось изменить состояние файла.';
      } finally {
        pending.delete(item.document_id);
        render();
      }
      if (changed) {
        try { await refresh(item); }
        catch { notice += ' Обновите список.'; render(); }
      }
    }
    if (!saved) return addAction('dismiss', 'Убрать из списка');
    if (archivedItem) addAction('restore', 'Восстановить');
    else addAction('archive', 'В архив');
    if (item.lifecycle_status !== 'deleted') addAction('delete', 'Удалить');
  });
}

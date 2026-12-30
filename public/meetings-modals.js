import { meetingHeaderReview, reviewHintTarget, mountAgendaHint, reviewForItem } from './meetings-hints.js';
import { mountDecisionHints } from './meetings-decision-hints.js';
import { invalidatePlanMeetingLink } from './meetings-plan-links.js';
import { agendaProposal, closeMeetingModal, meetingsState, $m, escMeeting, meetingApi, openMeetingModal, settingsReady, showMeetingNotice } from './meetings-state.js';

function userOptions(selected) {
  return '<option value="">Выберите сотрудника</option>' + (meetingsState.resources.users || []).map((user) =>
    `<option value="${escMeeting(user.id)}" ${user.id === selected ? 'selected' : ''}>${escMeeting(user.display_name)}${user.position ? ` · ${escMeeting(user.position)}` : ''}</option>`
  ).join('');
}

function templateState(template) {
  return {
    ready: 'готов', legacy_compatible: 'совместимый', draft: 'черновик', needs_setup: 'требует настройки', error: 'ошибка'
  }[template.readiness] || null;
}

export function templateOptions(selected, kind = null) {
  const templates = (meetingsState.resources.templates || []).filter((template) =>
    !kind || !template.document_kind || template.document_kind === kind
  );
  return '<option value="">Выберите DOCX</option>' + templates.map((template) => {
    const label = [
      template.display_name || template.title,
      template.version_no ? `версия ${Number(template.version_no)}` : template.original_name,
      templateState(template)
    ].filter(Boolean).join(' · ');
    return `<option value="${escMeeting(template.version_id)}" ${template.version_id === selected ? 'selected' : ''}>${escMeeting(label || 'DOCX-шаблон')}</option>`;
  }).join('');
}

function templateUploadField(kind, title, selected) {
  const name = kind === 'protocol' ? 'protocolTemplateVersionId' : 'extractTemplateVersionId';
  return `<div class="meeting-template-field">
    <label class="field"><span>${escMeeting(title)}</span><select name="${name}" required>${templateOptions(selected, kind)}</select></label>
    <label class="meeting-template-upload secondary-button">Загрузить DOCX<input type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" data-meeting-template-upload="${kind}" hidden></label>
  </div>`;
}

export function openSettingsModal() {
  const s = meetingsState.settings || {};
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>Параметры кафедры</span><h3 id="meeting-settings-title">Настройки заседаний</h3></div><button type="button" class="icon-button" data-close-meeting-modal>×</button></header>
    <form id="meeting-settings-form" class="meeting-modal-body">
      <div class="meeting-form-two">
        ${templateUploadField('protocol', 'Шаблон протокола', s.protocol_template_version_id)}
        ${templateUploadField('extract', 'Шаблон выписки', s.extract_template_version_id)}
      </div>
      <p class="meeting-helper">Загрузите обычный DOCX и назначьте поля непосредственно в предпросмотре. Старые шаблоны с {{AGENDA}} продолжают работать.</p>
      <div class="meeting-form-three">
        <label class="field"><span>Кворум</span><input name="quorum" type="number" min="1" step="1" value="${escMeeting(s.quorum || '')}" required></label>
        <label class="field"><span>Председатель</span><select name="chairpersonPersonId" required>${userOptions(s.chairperson_person_id)}</select></label>
        <label class="field"><span>Секретарь</span><select name="secretaryPersonId" required>${userOptions(s.secretary_person_id)}</select></label>
      </div>
      ${!(meetingsState.resources.templates || []).length ? '<div class="meeting-callout">Загрузите шаблон протокола и шаблон выписки. Для обычного DOCX после загрузки откройте «Настроить поля».</div>' : ''}
      ${!(meetingsState.resources.users || []).length ? '<div class="meeting-callout">Список сотрудников пуст. Добавьте пользователей/сотрудников кафедры.</div>' : ''}
      <div class="meeting-modal-actions"><span class="spacer"></span><button type="button" class="secondary-button" data-close-meeting-modal>Отмена</button><button type="submit" class="primary-button">Сохранить</button></div>
    </form>
  `);
}

export function openCreateMeetingModal() {
  if (!settingsReady()) {
    showMeetingNotice('Сначала заполните параметры заседаний.');
    return openSettingsModal();
  }
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>Новое заседание</span><h3>Дата и номер протокола</h3></div><button type="button" class="icon-button" data-close-meeting-modal>×</button></header>
    <form id="meeting-create-form" class="meeting-modal-body">
      <div class="meeting-form-two"><label class="field"><span>Дата</span><input name="meetingDate" type="date" value="${date}" required></label><label class="field"><span>Номер протокола</span><input name="protocolNumber" autocomplete="off" required placeholder="Например, 7"></label></div>
      <label class="field"><span>Название</span><input name="title" value="Заседание кафедры" required></label>
      <p class="meeting-helper">Председатель, секретарь, кворум и точные версии шаблонов копируются из настроек и сохраняются вместе с заседанием.</p>
      <div class="meeting-modal-actions"><button type="button" class="secondary-button" data-close-meeting-modal>Отмена</button><button type="submit" class="primary-button">Создать</button></div>
    </form>
  `);
}

export function openEditMeetingModal() {
  const meeting = meetingsState.meeting;
  if (!meeting) return;
  const reviews = (meeting.reviews || []).filter(meetingHeaderReview);
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>Заседание</span><h3>${reviews.length ? 'Исправить реквизиты' : 'Дата и номер'}</h3></div><button type="button" class="icon-button" data-close-meeting-modal>×</button></header>
    <form id="meeting-edit-form" class="meeting-modal-body">
      ${reviews.length ? `<div class="meeting-callout"><strong>Автоматика просит проверить:</strong> ${reviews.slice(0, 4).map((review) => escMeeting(review.title)).join(' · ')}</div>` : ''}
      <div class="meeting-form-two"><label class="field"><span>Дата</span><input name="meetingDate" type="date" value="${escMeeting(meeting.meeting_date || '')}" required></label><label class="field"><span>Номер протокола</span><input name="protocolNumber" value="${escMeeting(meeting.protocol_number || '')}" required></label></div>
      <label class="field"><span>Название</span><input name="title" value="${escMeeting(meeting.title || 'Заседание кафедры')}" required></label>
      ${meeting.source_document_id ? `<a class="meeting-source-link" href="/api/documents/${encodeURIComponent(meeting.source_document_id)}/content?variant=original" target="_blank" rel="noopener">Открыть исходный протокол</a>` : ''}
      <div class="meeting-modal-actions"><button type="button" class="secondary-button" data-close-meeting-modal>Отмена</button><button type="submit" class="primary-button">Сохранить исправления</button></div>
    </form>
  `);
}

export function openAgendaModal(item = null) {
  const proposal = agendaProposal(item);
  const fields = Object.entries({ heardText: 'Слушали', discussedText: 'Обсудили', decisionText: 'Решили' })
    .filter(([key]) => proposal?.[key]);
  const decision = item?.decision || item?.decisions?.[0] || null;
  const relatedReviews = (meetingsState.meeting?.reviews || []).filter(review =>
    item ? reviewForItem(review, item) : review.issue_code === 'agenda_missing');
  const hints = relatedReviews.filter(review => review.agendaHint && reviewHintTarget(review)?.agendaId === (item?.id || null));
  const hintSlot = field => hints.some(review => review.agendaHint.field === field)
    ? `<div class="meeting-callout agenda-hint" data-agenda-hint="${field}" role="status"></div>` : '';
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>Вопрос ${item ? `№${Number(item.item_no)}` : ''}</span><h3>${relatedReviews.length ? 'Проверить вопрос' : item ? 'Содержание вопроса' : 'Новый вопрос повестки'}</h3></div><button type="button" class="icon-button" aria-label="Закрыть" data-close-meeting-modal>×</button></header>
    <form id="agenda-item-form" data-agenda-id="${escMeeting(item?.id || '')}" class="meeting-modal-body">
      ${relatedReviews.length ? `<div class="meeting-callout">${relatedReviews.map((review) => escMeeting(review.title)).join(' · ')}</div>` : ''}
      ${item?.source_label ? `<div class="meeting-source-note">Источник: <strong>${escMeeting(item.source_label)}</strong></div>` : ''}
      ${fields.length ? `<details class="meeting-callout"><summary>Проект формулировок</summary>
        ${fields.map(([key, label]) => `<p><b>${label}</b> ${escMeeting(proposal[key])}</p>`).join('')}
        <button type="button" class="secondary-button" data-use-proposal>Заполнить пустые поля</button>
        <p>Проверьте факты. Сохранение внесёт заполненные поля в протокол.</p>
      </details>` : ''}
      <label class="field"><span>Вопрос повестки</span><textarea name="title" rows="2" required placeholder="Например: О рассмотрении научной статьи…">${escMeeting(item?.title || '')}</textarea></label>
      ${hintSlot('title')}
      <label class="field"><span>Слушали</span><textarea name="heardText" rows="3" placeholder="Кого заслушали и по существу вопроса">${escMeeting(item?.heard_text || '')}</textarea></label>
      <label class="field"><span>Обсудили</span><textarea name="discussedText" rows="3" placeholder="При необходимости">${escMeeting(item?.discussed_text || '')}</textarea></label>
      <label class="field"><span>Решили</span><textarea name="decisionText" rows="4" placeholder="Итоговое решение по этому вопросу">${escMeeting(item?.decision_text || decision?.text || '')}</textarea></label>
      ${hintSlot('decisionText')}
      <div class="meeting-form-two">
        <div class="meeting-decision-field">
          <label class="field"><span>Ответственный</span><input name="responsibleRaw" value="${escMeeting(decision?.responsible_raw || '')}" placeholder="Фамилия, подразделение или роль"></label>
          <div class="meeting-decision-hints" role="status" data-decision-hints="responsibleRaw"></div>
        </div>
        <div class="meeting-decision-field">
          <label class="field"><span>Срок</span><input name="dueDate" type="date" value="${escMeeting(decision?.due_date || '')}"></label>
          <div class="meeting-decision-hints" role="status" data-decision-hints="dueDate"></div>
        </div>
      </div>
      <p class="meeting-helper" data-hint-note hidden>Проверьте формулировку. После сохранения она войдёт в протокол.</p>
      <p class="meeting-helper">Сохранение обновит карточку, календарь и поиск. Исходный документ и автоматическое извлечение останутся в истории.</p>
      <div class="meeting-modal-actions">${item ? '<button type="button" class="danger-text-button" data-delete-agenda>Удалить вопрос</button>' : ''}<span class="spacer"></span><button type="button" class="secondary-button" data-close-meeting-modal>Отмена</button><button type="submit" class="primary-button">Сохранить</button></div>
    </form>
  `);
  const form = $m('#agenda-item-form');
  form.dataset.meetingId = meetingsState.meeting.id;
  form.dataset.updatedAt = item?.updated_at || meetingsState.meeting.updated_at || '';
  const checkName = relatedReviews.some(review => reviewHintTarget(review)?.field === 'responsibleRaw');
  mountDecisionHints(form, meetingsState.resources.users || [], checkName);
  for (const review of hints) mountAgendaHint(form, review);
  form.querySelector('[data-use-proposal]')?.addEventListener('click', () => {
    for (const [key] of fields) {
      if (form.elements[key].value.trim()) continue;
      form.elements[key].value = proposal[key];
      form.elements[key].dispatchEvent(new Event('input', { bubbles: true }));
    }
    form.elements.decisionText.focus();
  });
}

export async function openSourceModal(defaultCategory = 'all') {
  const data = await meetingApi('/api/meeting-agenda-sources?limit=700');
  meetingsState.sources = data.items || [];
  meetingsState.currentSourceFilter = defaultCategory;
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>Повестка заседания</span><h3>Добавить вопрос в повестку</h3></div><button type="button" class="icon-button" data-close-meeting-modal>×</button></header>
    <div class="meeting-modal-body">
      <div class="meeting-source-tabs" role="tablist">
        <button type="button" class="meeting-source-tab ${defaultCategory === 'all' ? 'active' : ''}" data-source-filter="all">Все источники</button>
        <button type="button" class="meeting-source-tab ${defaultCategory === 'plan_item' ? 'active' : ''}" data-source-filter="plan_item">📋 Планы кафедры</button>
        <button type="button" class="meeting-source-tab ${defaultCategory === 'agenda_item' ? 'active' : ''}" data-source-filter="agenda_item">🏛️ Из других заседаний</button>
        <button type="button" class="meeting-source-tab ${defaultCategory === 'standard_template' ? 'active' : ''}" data-source-filter="standard_template">⭐ Типовые вопросы</button>
        <button type="button" class="meeting-source-tab ai-tab" data-source-action="ai-suggest">✨ Подобрать через ИИ</button>
      </div>
      <label class="meeting-source-search"><span aria-hidden="true">⌕</span><input id="meeting-source-search" type="search" placeholder="Поиск по названию, номеру протокола, теме..."></label>
      <div id="meeting-source-list" class="meeting-source-list"></div>
    </div>
  `);
  renderSources('', defaultCategory);

  const modalEl = $m('#meeting-modal');
  if (modalEl) {
    modalEl.querySelectorAll('[data-source-filter]').forEach((tab) => {
      tab.addEventListener('click', () => {
        modalEl.querySelectorAll('[data-source-filter]').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        meetingsState.currentSourceFilter = tab.dataset.sourceFilter;
        const q = $m('#meeting-source-search')?.value || '';
        renderSources(q, meetingsState.currentSourceFilter);
      });
    });
    modalEl.querySelector('[data-source-action="ai-suggest"]')?.addEventListener('click', () => {
      openAiAgendaModal();
    });
    const searchInput = modalEl.querySelector('#meeting-source-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        renderSources(e.target.value, meetingsState.currentSourceFilter || 'all');
      });
    }
  }
}

export function renderSources(query, category = 'all') {
  const target = $m('#meeting-source-list');
  if (!target) return;
  const q = String(query || '').trim().toLocaleLowerCase('ru-RU');
  const cat = category || meetingsState.currentSourceFilter || 'all';

  const items = meetingsState.sources.filter((source) => {
    if (cat !== 'all' && source.kind !== cat) return false;
    if (!q) return true;
    return [source.title, source.questionTitle, source.label, source.meta].join(' ').toLocaleLowerCase('ru-RU').includes(q);
  });

  target.innerHTML = items.length ? items.map((source) => `
    <button type="button" class="meeting-source-card" data-source-kind="${escMeeting(source.kind)}" data-source-id="${escMeeting(source.id)}">
      <span><strong>${escMeeting(source.questionTitle)}</strong><small>${escMeeting(source.label)}${source.meta ? ` · ${escMeeting(source.meta)}` : ''}</small></span><span aria-hidden="true">＋</span>
    </button>`).join('') : '<div class="empty-state">Подходящих источников в этой категории не найдено.</div>';
}

export async function openAiAgendaModal() {
  const meeting = meetingsState.meeting;
  const dateText = meeting?.meeting_date ? meeting.meeting_date : 'текущий месяц';
  openMeetingModal(`
    <header class="meeting-modal-head"><div><span>ИИ-ассистент</span><h3>✨ Подбор повестки заседания</h3></div><button type="button" class="icon-button" data-close-meeting-modal>×</button></header>
    <div class="meeting-modal-body ai-agenda-modal-body">
      <p class="meeting-helper">Проект повестки на <strong>${escMeeting(dateText)}</strong>. Решения и поручения не создаются.</p>
      <div id="ai-agenda-loading" class="assistant-progress-card">
        <div class="assistant-progress-spinner"></div>
        <span>ИИ анализирует планы и поручения кафедры...</span>
      </div>
      <div id="ai-agenda-results" class="ai-agenda-results hidden"></div>
    </div>
  `);
  const loading = $m('#ai-agenda-loading');
  const results = $m('#ai-agenda-results');
  const current = () => results.isConnected && !results.closest('.meeting-modal.hidden') && meetingsState.selectedMeetingId === meeting?.id;
  try {
    const data = await meetingApi('/api/assistant/suggest-agenda', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ meetingId: meeting?.id })
    });
    if (!current()) return;
    loading.classList.add('hidden');
    results.classList.remove('hidden');
    const topics = data.topics || [];
    if (!topics.length) {
      results.innerHTML = '<div class="empty-state">ИИ не сформировал вопросы. Попробуйте выбрать типовые вопросы вручную.</div>';
      return;
    }
    results.innerHTML = `
      <div class="ai-agenda-explanation">${escMeeting(data.explanation || 'Рекомендованный перечень вопросов повестки:')}</div>
      <div class="ai-agenda-list">
        ${topics.map((t, idx) => `
          <label class="ai-agenda-card">
            <input type="checkbox" name="aiAgendaSelect" value="${idx}" checked>
            <div class="ai-agenda-card-body">
              <strong>${escMeeting(t.title)}</strong>
              ${t.heardText ? `<div><b>Проект выступления</b> ${escMeeting(t.heardText)}</div>` : ''}
              ${t.decisionText ? `<div><b>Проект решения</b> ${escMeeting(t.decisionText)}</div>` : ''}
              ${t.speaker ? `<small class="ai-agenda-speaker">Докладчик: ${escMeeting(t.speaker)}</small>` : ''}
              <small data-agenda-result></small>
            </div>
          </label>
        `).join('')}
      </div>
      <p role="status"></p>
      <div class="meeting-modal-actions">
        <button type="button" class="secondary-button" data-close-meeting-modal>Закрыть</button>
        <span class="spacer"></span>
        <button type="button" class="primary-button" id="btn-apply-ai-agenda">Добавить выбранные (${topics.length}) в повестку</button>
      </div>
    `;
    const btnApply = results.querySelector('#btn-apply-ai-agenda');
    const checkboxes = results.querySelectorAll('input[name="aiAgendaSelect"]');
    const status = results.querySelector('[role="status"]');
    const selected = () => [...checkboxes].filter(c => c.checked && !c.disabled);
    const updateCount = () => {
      const pending = selected();
      const retry = pending.length && pending.every(c => c.dataset.failed);
      btnApply.textContent = `${retry ? 'Повторить добавление' : 'Добавить проекты'} (${pending.length})`;
      btnApply.disabled = !pending.length;
    };
    checkboxes.forEach(c => c.addEventListener('change', updateCount));
    updateCount();
    btnApply.addEventListener('click', async () => {
      const pending = selected();
      btnApply.disabled = true;
      checkboxes.forEach(c => { c.disabled = true; });
      let added = 0;
      let duplicates = 0;
      for (const checkbox of pending) {
        if (!current()) break;
        const topic = topics[Number(checkbox.value)];
        const result = checkbox.closest('label').querySelector('[data-agenda-result]');
        try {
          await meetingApi(`/api/meetings/${encodeURIComponent(meeting.id)}/agenda`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              proposal: true, title: topic.title, heardText: topic.heardText,
              discussedText: topic.discussedText, decisionText: topic.decisionText,
              sourceKind: topic.sourceKind || null, sourceId: topic.sourceId || null
            })
          });
          added++;
          result.textContent = 'Добавлено';
          if (topic.sourceKind === 'plan_item') invalidatePlanMeetingLink(topic.sourceId);
        } catch (error) {
          if (error.code !== 'agenda_source_duplicate') {
            result.textContent = error.message;
            checkbox.dataset.failed = 'true';
            continue;
          }
          duplicates++;
          result.textContent = 'Уже в повестке';
        }
        checkbox.checked = false;
        checkbox.dataset.done = 'true';
        delete checkbox.dataset.failed;
      }
      const failed = pending.filter(c => c.dataset.failed).length;
      let message = `Добавлено — ${added}. Уже в повестке — ${duplicates}. Ошибок — ${failed}.`;
      if (added || duplicates) {
        window.dispatchEvent(new CustomEvent('kafedra:meeting-updated', { detail: { meetingId: meeting.id } }));
        try {
          const { loadMeeting } = await import('./meetings-data.js');
          if (meetingsState.selectedMeetingId === meeting.id) await loadMeeting(meeting.id, false);
        } catch {
          message += ' Не удалось обновить список. Откройте заседание повторно.';
        }
      }
      if (!current()) return;
      if (!failed) {
        closeMeetingModal();
        showMeetingNotice(message);
      } else {
        status.textContent = message;
        checkboxes.forEach(c => { c.disabled = Boolean(c.dataset.done); });
        updateCount();
      }
    });
  } catch (err) {
    if (!current()) return;
    loading.classList.remove('hidden');
    loading.innerHTML = `<p class="error-text">Не удалось получить рекомендации: ${escMeeting(err.message)}</p>`;
  }
}

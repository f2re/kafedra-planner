import { meetingsState, meetingApi, escMeeting } from './meetings-state.js';

export function meetingHeaderReview(review) {
  return ['meeting_date_missing', 'protocol_number_missing', 'protocol_year_mismatch'].includes(review.issue_code)
    || review.issue_code.startsWith('protocol_meeting_');
}

export function reviewHintTarget(review) {
  const session = window.kafedraAuthContext;
  if (session?.authEnabled && !['manager', 'admin'].includes(session.role)) return null;
  const meeting = meetingsState.meeting;
  if (!meeting || !review) return null;
  if (review.agendaHint?.meetingId === meeting.id) {
    const label = review.agendaHint.field === 'title' ? 'Подобрать вопрос' : 'Подобрать решение';
    return { ...review.agendaHint, label };
  }
  const { agendaId, decisionId } = review.context || {};
  // The editor only writes the first decision. Don't direct another decision's review there.
  if (!decisionId) return null;
  const item = meeting.agenda.find(row => row.decision?.id === decisionId);
  if (!item || (agendaId && agendaId !== item.id)) return null;
  const target = { meetingId: meeting.id, agendaId: item.id };
  if (review.issue_code === 'responsible_person_unresolved_' + decisionId) {
    return { ...target, field: 'responsibleRaw', label: 'Уточнить ответственного · №' + item.item_no };
  }
  if (review.issue_code === 'protocol_recognition_question_due_ambiguous_' + item.id) {
    return { ...target, field: 'dueDate', label: 'Уточнить срок · №' + item.item_no };
  }
  return null;
}

export function reviewForItem(review, item) {
  const { agendaId, existingAgendaId, decisionId } = review.context || {};
  return agendaId === item.id || existingAgendaId === item.id ||
    Boolean(decisionId && item.decisions?.some(d => d.id === decisionId)) ||
    review.issue_code?.includes(item.id) || Boolean(item.decision?.id && review.issue_code?.includes(item.decision.id));
}

export function mountAgendaHint(form, review) {
  const { meetingId, agendaId, field } = review.agendaHint;
  const input = form.elements[field];
  const slot = form.querySelector('[data-agenda-hint="' + field + '"]');
  const current = () => form.isConnected && !form.closest('.meeting-modal.hidden')
    && meetingsState.selectedMeetingId === meetingId && (form.dataset.agendaId || null) === agendaId;
  const isTitle = field === 'title';
  const label = isTitle ? 'вопрос' : 'решение';
  const original = input.value;
  let edited = false;
  input.addEventListener('input', () => {
    edited = true;
    slot.querySelector('[data-insert-hint]')?.remove();
  });

  async function load() {
    slot.textContent = 'Ищем ' + label + ' в протоколе…';
    try {
      const data = await meetingApi('/api/assistant/review-repair', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reviewItemId: review.id })
      });
      if (!current()) return;
      if (data.reviewId !== review.id || data.agendaId !== agendaId || data.meetingId !== meetingId ||
          data.field !== field || data.versionId !== review.source_id) throw new Error('Проверьте актуальную редакцию протокола.');
      const sourceLink = `<a class="meeting-source-link" href="/api/documents/${encodeURIComponent(data.documentId)}/content?variant=original" target="_blank" rel="noopener">Открыть исходный протокол</a>`;
      const hint = data.extracted;
      if (!hint?.value) {
        slot.innerHTML = `Недостаточно данных. Сверьте ${label} с исходником или введите вручную. ${sourceLink}`;
        return;
      }
      const { lineStart, lineEnd } = hint.locator;
      const range = lineStart === lineEnd ? 'Строка ' + lineStart : 'Строки ' + lineStart + '–' + lineEnd;
      const kind = hint.kind === 'quote' ? 'Найдено в протоколе' : hint.method === 'model' ? 'Проект ИИ' : 'Проект по обсуждению';
      slot.innerHTML = `<strong>${kind}</strong><p>${escMeeting(hint.value)}</p>
        <details><summary>${range} · сверить с источником</summary>
          <blockquote>${escMeeting(hint.sourceQuote)}</blockquote>
          ${sourceLink}
        </details>
        ${!edited && input.value === original ? '<button type="button" class="secondary-button" data-insert-hint>Вставить ' + label + '</button>' : ''}`;
      const insert = slot.querySelector('[data-insert-hint]');
      if (insert) insert.onclick = () => {
        if (!current() || edited || input.value !== original) return;
        input.value = hint.value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        const note = form.querySelector('[data-hint-note]');
        note.hidden = false;
        if (!isTitle && hint.kind === 'quote') {
          for (const key of ['heardText', 'discussedText']) {
            const item = meetingsState.meeting.agenda.find(row => row.id === agendaId);
            let history;
            try { history = JSON.parse(item?.evidence_json || '{}').manualCorrections; } catch { continue; }
            if (history?.some(edit => edit.fields?.includes(key))) continue;
            const other = form.elements[key];
            if (other.value !== other.defaultValue || !other.value.endsWith(hint.sourceQuote)) continue;
            const earlier = other.value.slice(0, -hint.sourceQuote.length).trimEnd();
            if (earlier && !other.value.endsWith('\n' + hint.sourceQuote)) continue;
            other.value = earlier;
            note.textContent = 'Фрагмент перенесён из поля «' + (key === 'heardText' ? 'Слушали' : 'Обсудили') +
              '» в «Решили». Проверьте оба поля перед сохранением.';
            break;
          }
        }
      };
    } catch (error) {
      if (!current()) return;
      slot.innerHTML = `<span>${escMeeting(error.message)}</span> <button type="button" class="quiet-button">Повторить поиск</button>`;
      slot.querySelector('button').onclick = load;
    }
  }
  load();
}

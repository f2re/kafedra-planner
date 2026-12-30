import { openAgendaTransferModal } from './meetings-transfer.js';
import { reviewHintTarget } from './meetings-hints.js';
import { meetingsState, $m, ensureMeetingsUi, closeMeetingModal, showMeetingNotice } from './meetings-state.js';
import { activateMeetingsView } from './meetings-view.js';
import { openAgendaModal, openCreateMeetingModal, openEditMeetingModal, openSettingsModal, openSourceModal, openAiAgendaModal, renderSources } from './meetings-modals-flow.js';
import { addSourceQuestion, createMeetingFromForm, deleteAgenda, editMeetingFromForm, generateDocument, generateDocumentFromForm, moveAgenda, saveAgendaForm, saveSettings, uploadMeetingTemplateInput } from './meetings-actions.js';
import { schedulePlanMeetingLinks } from './meetings-plan-links.js';
import { loadMeeting, loadMeetings } from './meetings-data.js';
import { renderMeetingDetail } from './meetings-render.js';
import {
  handleCalendarAction,
  handleQuestionsReload,
  navigateToMeetingQuestion,
  openAgendaItemFragment,
  openQuestionFragmentById,
  openQuestionsExportDialog,
  renderQuestionsTab,
  switchMeetingsTab
} from './meetings-questions.js';

let meetingSearchTimer = null;
let questionsSearchTimer = null;

document.addEventListener('click', (event) => {
  const meetingNav = event.target.closest('[data-view="meetings"]');
  if (meetingNav) {
    event.preventDefault();
    event.stopImmediatePropagation();
    activateMeetingsView();
    return;
  }
  const subTab = event.target.closest('[data-meetings-tab]');
  if (subTab) {
    switchMeetingsTab(subTab.dataset.meetingsTab).catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.closest('#meeting-all-years-toggle')) {
    meetingsState.allYears = !meetingsState.allYears;
    try { window.localStorage.setItem('kafedra-meetings-all-years', meetingsState.allYears ? '1' : '0'); } catch {}
    const btn = $m('#meeting-all-years-toggle');
    if (btn) {
      btn.classList.toggle('active', meetingsState.allYears);
      btn.setAttribute('aria-pressed', meetingsState.allYears ? 'true' : 'false');
    }
    loadMeetings().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.closest('#meetings-export-open-button') || event.target.closest('[data-open-questions-export]')) {
    openQuestionsExportDialog().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.closest('[data-reset-meeting-filters]')) {
    meetingsState.meetingQuery = '';
    meetingsState.meetingStatusFilter = 'all';
    const search = $m('#meeting-search-input');
    const status = $m('#meeting-status-filter');
    if (search) search.value = '';
    if (status) status.value = 'all';
    loadMeetings().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.closest('[data-open-meeting-settings]') || event.target.closest('#meeting-settings-button')) return openSettingsModal();
  if (event.target.closest('#meeting-create-button')) return openCreateMeetingModal();
  if (event.target.closest('[data-close-meeting-modal]') || event.target.id === 'meeting-modal-backdrop') return closeMeetingModal();
  const linked = event.target.closest('[data-open-linked-meeting]');
  if (linked) {
    activateMeetingsView(linked.dataset.openLinkedMeeting);
    return;
  }
  const calAction = event.target.closest('[data-cal-mode], [data-cal-month], [data-cal-nav], [data-cal-open-meeting], [data-cal-export-meeting], [data-cal-meeting]');
  if (calAction) {
    handleCalendarAction(calAction).catch((error) => showMeetingNotice(error.message));
    return;
  }
  const openQuestionMeeting = event.target.closest('[data-open-question-meeting]');
  if (openQuestionMeeting) {
    navigateToMeetingQuestion(
      openQuestionMeeting.dataset.openQuestionMeeting,
      openQuestionMeeting.dataset.questionId || null
    ).catch((error) => showMeetingNotice(error.message));
    return;
  }
  const openQuestionFragment = event.target.closest('[data-open-question-fragment]');
  if (openQuestionFragment) {
    openQuestionFragmentById(openQuestionFragment.dataset.openQuestionFragment);
    return;
  }
  if (event.target.closest('[data-questions-select-all]')) {
    const allIds = (meetingsState.questions || []).map((q) => q.agenda_item_id);
    const allSelected = allIds.length > 0 && allIds.every((id) => meetingsState.selectedQuestions.has(id));
    if (allSelected) meetingsState.selectedQuestions.clear();
    else allIds.forEach((id) => meetingsState.selectedQuestions.add(id));
    renderQuestionsTab();
    return;
  }
  if (event.target.closest('[data-questions-clear-selection]')) {
    meetingsState.selectedQuestions.clear();
    renderQuestionsTab();
    return;
  }
  if (event.target.closest('[data-questions-reset]')) {
    meetingsState.questionsFilters = { year: 'all', q: '', decisionState: 'all', meetingId: '' };
    const search = $m('#questions-search-input');
    if (search) search.value = '';
    handleQuestionsReload().catch((error) => showMeetingNotice(error.message));
    return;
  }
  const card = event.target.closest('.meeting-card[data-meeting-id]');
  if (card) return loadMeeting(card.dataset.meetingId).catch((error) => showMeetingNotice(error.message));
  const hint = event.target.closest('[data-review-hint]');
  if (hint) return openReviewHint(hint.dataset.reviewHint);
  if (event.target.closest('[data-edit-meeting]')) return openEditMeetingModal();
  if (event.target.closest('[data-add-manual-question]')) return openAgendaModal();
  if (event.target.closest('[data-add-source-question]')) return openSourceModal().catch((error) => showMeetingNotice(error.message));
  if (event.target.closest('[data-ai-suggest-agenda]')) return openAiAgendaModal().catch((error) => showMeetingNotice(error.message));
  const source = event.target.closest('[data-source-kind][data-source-id]');
  if (source) return addSourceQuestion(source).catch((error) => showMeetingNotice(error.message));
  const agendaFragment = event.target.closest('[data-open-agenda-fragment]');
  if (agendaFragment) {
    const id = agendaFragment.dataset.openAgendaFragment;
    const item = meetingsState.meeting?.agenda?.find((candidate) => candidate.id === id);
    if (item) openAgendaItemFragment(item, meetingsState.meeting);
    return;
  }
  const edit = event.target.closest('[data-agenda-edit]');
  if (edit) {
    const id = edit.closest('[data-agenda-item]')?.dataset.agendaItem;
    const item = meetingsState.meeting?.agenda?.find((candidate) => candidate.id === id);
    if (item) openAgendaModal(item);
    return;
  }
  const transfer = event.target.closest('[data-agenda-transfer]');
  if (transfer) {
    const id = transfer.closest('[data-agenda-item]')?.dataset.agendaItem;
    return openAgendaTransferModal(meetingsState.meeting?.agenda?.find((item) => item.id === id));
  }
  const move = event.target.closest('[data-agenda-move]');
  if (move) return moveAgenda(move).catch((error) => showMeetingNotice(error.message));
  if (event.target.closest('[data-delete-agenda]')) return deleteAgenda().catch((error) => showMeetingNotice(error.message));
  if (event.target.closest('[data-generate-protocol]')) return generateDocument('protocol').catch((error) => showMeetingNotice(error.message));
  if (event.target.closest('[data-generate-extract]')) return generateDocument('extract').catch((error) => showMeetingNotice(error.message));
}, true);

document.addEventListener('change', (event) => {
  const templateInput = event.target.closest('[data-meeting-template-upload]');
  if (templateInput) {
    uploadMeetingTemplateInput(templateInput).catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.id === 'meeting-status-filter') {
    meetingsState.meetingStatusFilter = event.target.value || 'all';
    loadMeetings().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.id === 'questions-year-filter') {
    meetingsState.questionsFilters.year = event.target.value || 'all';
    handleQuestionsReload().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.id === 'questions-state-filter') {
    meetingsState.questionsFilters.decisionState = event.target.value || 'all';
    handleQuestionsReload().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.id === 'questions-meeting-filter') {
    meetingsState.questionsFilters.meetingId = event.target.value || '';
    handleQuestionsReload().catch((error) => showMeetingNotice(error.message));
    return;
  }
  if (event.target.id === 'questions-toggle-all') {
    const allIds = (meetingsState.questions || []).map((q) => q.agenda_item_id);
    if (event.target.checked) allIds.forEach((id) => meetingsState.selectedQuestions.add(id));
    else meetingsState.selectedQuestions.clear();
    renderQuestionsTab();
    return;
  }
  const questionCheck = event.target.closest('[data-select-question]');
  if (questionCheck) {
    const id = questionCheck.dataset.selectQuestion;
    if (questionCheck.checked) meetingsState.selectedQuestions.add(id);
    else meetingsState.selectedQuestions.delete(id);
    renderQuestionsTab();
    return;
  }
  const checkbox = event.target.closest('[data-extract-item]');
  if (!checkbox) return;
  if (checkbox.checked) meetingsState.selectedForExtract.add(checkbox.dataset.extractItem);
  else meetingsState.selectedForExtract.delete(checkbox.dataset.extractItem);
  renderMeetingDetail();
}, true);

document.addEventListener('input', (event) => {
  if (event.target.id === 'meeting-source-search') {
    renderSources(event.target.value);
    return;
  }
  if (event.target.id === 'meeting-search-input') {
    meetingsState.meetingQuery = event.target.value;
    clearTimeout(meetingSearchTimer);
    meetingSearchTimer = setTimeout(() => {
      loadMeetings().catch((error) => showMeetingNotice(error.message));
    }, 200);
    return;
  }
  if (event.target.id === 'questions-search-input') {
    meetingsState.questionsFilters.q = event.target.value;
    clearTimeout(questionsSearchTimer);
    questionsSearchTimer = setTimeout(() => {
      handleQuestionsReload().catch((error) => showMeetingNotice(error.message));
    }, 200);
  }
}, true);

document.addEventListener('submit', (event) => {
  if (event.target.id === 'meeting-settings-form') {
    event.preventDefault();
    saveSettings(event.target).catch((error) => showMeetingNotice(error.message));
  }
  if (event.target.id === 'meeting-create-form') {
    event.preventDefault();
    createMeetingFromForm(event.target).catch((error) => showMeetingNotice(error.message));
  }
  if (event.target.id === 'meeting-edit-form') {
    event.preventDefault();
    editMeetingFromForm(event.target).catch((error) => showMeetingNotice(error.message));
  }
  if (event.target.id === 'agenda-item-form') {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    form.inert = true;
    saveAgendaForm(form).catch(error => showMeetingNotice(error.message))
      .finally(() => { button.disabled = false; form.inert = false; });
  }
  if (event.target.id === 'meeting-generate-form') {
    event.preventDefault();
    generateDocumentFromForm(event.target).catch((error) => showMeetingNotice(error.message));
  }
}, true);

window.addEventListener('kafedra:view-changed', (event) => {
  if (event.detail?.view !== 'meetings') meetingsState.active = false;
  if (event.detail?.view === 'plans') schedulePlanMeetingLinks();
});

const planDetail = $m('#plan-detail');
if (planDetail) {
  new MutationObserver((mutations) => {
    if (mutations.some((mutation) => [...mutation.addedNodes].some((node) =>
      node.nodeType === 1 && (node.matches?.('[data-plan-item-row]') || node.querySelector?.('[data-plan-item-row]'))
    ))) schedulePlanMeetingLinks();
  }).observe(planDetail, { childList: true, subtree: true });
}

ensureMeetingsUi();
function openReviewHint(reviewId) {
  const meeting = meetingsState.meeting;
  const target = reviewHintTarget(meeting?.reviews?.find(review => review.id === reviewId));
  const item = meeting?.agenda?.find(entry => entry.id === target?.agendaId);
  if (!target || target.meetingId !== meeting?.id || (target.agendaId && !item)) {
    return showMeetingNotice('Вопрос изменился. Проверьте повестку.');
  }
  openAgendaModal(item || null);
  const field = $m('#agenda-item-form').elements[target.field];
  field.focus();
  field.scrollIntoView({ block: 'center' });
}

window.kafedraOpenMeeting = async (meetingId, reviewId) => {
  await activateMeetingsView(meetingId);
  if (reviewId && meetingsState.active && meetingsState.meeting?.id === meetingId) openReviewHint(reviewId);
};

import { meetingsState, $m, $$m, ensureMeetingsUi, showMeetingNotice } from './meetings-state.js';
import { loadMeetingsView } from './meetings-data.js';
import { renderMeetingsCalendar, renderQuestionsTab, switchMeetingsTab } from './meetings-questions.js';

export function activateMeetingsView(meetingId = null) {
  ensureMeetingsUi();
  meetingsState.active = true;
  if (meetingId) {
    meetingsState.selectedMeetingId = meetingId;
    meetingsState.activeTab = 'meetings';
  }
  $$m('.nav-item, .mobile-tab').forEach((button) => button.classList.toggle('active', button.dataset.view === 'meetings'));
  $$m('[data-view-panel]').forEach((panel) => panel.classList.toggle('active', panel.dataset.viewPanel === 'meetings'));
  if ($m('#page-title')) $m('#page-title').textContent = 'Заседания';
  if ($m('#page-subtitle')) $m('#page-subtitle').textContent = 'Повестка, календарь, вопросы и выгрузка по шаблонам';
  $m('#calendar-mode-switch')?.classList.add('hidden');
  document.body.classList.remove('mobile-sidebar-open');

  const allYearsBtn = $m('#meeting-all-years-toggle');
  if (allYearsBtn) {
    allYearsBtn.classList.toggle('active', meetingsState.allYears);
    allYearsBtn.setAttribute('aria-pressed', meetingsState.allYears ? 'true' : 'false');
  }

  document.querySelectorAll('[data-meetings-tab]').forEach((btn) => {
    const active = btn.dataset.meetingsTab === meetingsState.activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-meetings-tabpanel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.meetingsTabpanel !== meetingsState.activeTab);
  });

  window.dispatchEvent(new CustomEvent('kafedra:view-changed', { detail: { view: 'meetings' } }));
  return loadMeetingsView(meetingId)
    .then(() => {
      if (meetingsState.activeTab === 'calendar') renderMeetingsCalendar();
      if (meetingsState.activeTab === 'questions') renderQuestionsTab();
    })
    .catch((error) => showMeetingNotice(error.message));
}

export { switchMeetingsTab };

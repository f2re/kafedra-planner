import { meetingsState, $m, meetingApi } from './meetings-state.js';
import { renderMeetingDetail, renderMeetingList, renderSettingsSummary } from './meetings-render.js';

let questionsLoadToken = 0;
let calendarLoadToken = 0;

export async function loadMeetingSettings() {
  const data = await meetingApi('/api/meeting-settings');
  meetingsState.settings = data.settings || null;
  meetingsState.resources = data.resources || { users: [], templates: [] };
  renderSettingsSummary();
}

export async function loadMeetings(preferredId = null) {
  const year = meetingsState.allYears
    ? 'all'
    : (Number(meetingsState.selectedYear) || new Date().getFullYear());
  const params = new URLSearchParams({ limit: '500', year: String(year) });
  if (meetingsState.meetingQuery.trim()) params.set('q', meetingsState.meetingQuery.trim());
  if (meetingsState.meetingStatusFilter === 'needs_review') {
    params.set('hasReviews', 'true');
  } else if (meetingsState.meetingStatusFilter && meetingsState.meetingStatusFilter !== 'all') {
    params.set('status', meetingsState.meetingStatusFilter);
  }
  const data = await meetingApi(`/api/meetings?${params.toString()}`);
  meetingsState.meetings = data.items || [];
  if (preferredId) meetingsState.selectedMeetingId = preferredId;
  if (meetingsState.selectedMeetingId && !meetingsState.meetings.some((item) => item.id === meetingsState.selectedMeetingId)) {
    const hasActiveFilter = Boolean(meetingsState.meetingQuery.trim() || meetingsState.meetingStatusFilter !== 'all');
    if (hasActiveFilter && !preferredId) {
      meetingsState.selectedMeetingId = meetingsState.meetings[0]?.id || null;
    } else {
      try {
        await loadMeeting(meetingsState.selectedMeetingId, false);
        return;
      } catch {
        meetingsState.selectedMeetingId = null;
      }
    }
  }
  if (!meetingsState.selectedMeetingId && meetingsState.meetings.length) meetingsState.selectedMeetingId = meetingsState.meetings[0].id;
  renderMeetingList();
  if (meetingsState.selectedMeetingId) await loadMeeting(meetingsState.selectedMeetingId, false);
  else {
    meetingsState.meeting = null;
    meetingsState.selectedForExtract.clear();
    renderMeetingDetail();
  }
}

export async function loadMeeting(meetingId, resetSelection = true) {
  meetingsState.meeting = await meetingApi(`/api/meetings/${encodeURIComponent(meetingId)}`);
  meetingsState.selectedMeetingId = meetingId;
  if (!meetingsState.meetings.some((item) => item.id === meetingId)) {
    meetingsState.meetings.unshift({
      ...meetingsState.meeting,
      agenda_count: (meetingsState.meeting.agenda || []).length,
      document_count: (meetingsState.meeting.documents || []).length,
      open_review_count: meetingsState.meeting.open_review_count || 0,
      outside_selected_year: !meetingsState.allYears
    });
  }
  if (resetSelection) meetingsState.selectedForExtract.clear();
  else {
    const valid = new Set((meetingsState.meeting.agenda || []).map((item) => item.id));
    meetingsState.selectedForExtract = new Set([...meetingsState.selectedForExtract].filter((id) => valid.has(id)));
  }
  renderMeetingList();
  renderMeetingDetail();
}

export function updateQuestionsTabBadge() {
  const badge = $m('#meetings-questions-tab-count');
  if (!badge) return;
  const count = Number(meetingsState.questionsTotal || 0);
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count <= 0);
}

export async function loadExportTemplates() {
  const data = await meetingApi('/api/meetings/export-templates');
  meetingsState.exportTemplates = data.templates || [];
  return meetingsState.exportTemplates;
}

export async function loadMeetingQuestions() {
  const token = ++questionsLoadToken;
  meetingsState.questionsLoading = true;
  const f = meetingsState.questionsFilters;
  const params = new URLSearchParams();
  if (f.year) params.set('year', String(f.year));
  if (f.q?.trim()) params.set('q', f.q.trim());
  if (f.decisionState && f.decisionState !== 'all') params.set('decisionState', f.decisionState);
  if (f.meetingId) params.set('meetingId', f.meetingId);
  try {
    const data = await meetingApi(`/api/meetings/questions?${params.toString()}`);
    if (token !== questionsLoadToken) return data;
    meetingsState.questions = data.questions || [];
    meetingsState.questionsTotal = Number(data.total ?? meetingsState.questions.length);
    meetingsState.questionYears = data.years || [];
    if (Array.isArray(data.templates)) meetingsState.exportTemplates = data.templates;
    const validIds = new Set(meetingsState.questions.map((q) => q.agenda_item_id));
    meetingsState.selectedQuestions = new Set([...meetingsState.selectedQuestions].filter((id) => validIds.has(id)));
    updateQuestionsTabBadge();
    return data;
  } finally {
    if (token === questionsLoadToken) meetingsState.questionsLoading = false;
  }
}

export async function loadCalendarData() {
  const token = ++calendarLoadToken;
  meetingsState.calendarLoading = true;
  const year = meetingsState.calendarCursor.year || new Date().getFullYear();
  try {
    const [meetingsData, questionsData] = await Promise.all([
      meetingApi(`/api/meetings?limit=500&year=${encodeURIComponent(year)}`),
      meetingApi(`/api/meetings/questions?year=${encodeURIComponent(year)}&decisionState=with_due_date`)
    ]);
    if (token !== calendarLoadToken) return;
    meetingsState.calendarMeetings = meetingsData.items || [];
    meetingsState.calendarQuestions = questionsData.questions || [];
    if (Array.isArray(questionsData.templates) && !meetingsState.exportTemplates.length) {
      meetingsState.exportTemplates = questionsData.templates;
    }
    if (meetingsState.calendarSelectedMeetingId) {
      try {
        meetingsState.calendarSelectedMeeting = await meetingApi(
          `/api/meetings/${encodeURIComponent(meetingsState.calendarSelectedMeetingId)}`
        );
      } catch {
        meetingsState.calendarSelectedMeetingId = null;
        meetingsState.calendarSelectedMeeting = null;
      }
    }
  } finally {
    if (token === calendarLoadToken) meetingsState.calendarLoading = false;
  }
}

export async function loadCalendarMeetingDetail(meetingId) {
  meetingsState.calendarSelectedMeetingId = meetingId;
  meetingsState.calendarSelectedMeeting = await meetingApi(`/api/meetings/${encodeURIComponent(meetingId)}`);
  return meetingsState.calendarSelectedMeeting;
}

export async function loadMeetingsView(meetingId = null) {
  const jobs = [loadMeetingSettings(), loadMeetings(meetingId)];
  if (meetingsState.activeTab === 'calendar') jobs.push(loadCalendarData());
  if (meetingsState.activeTab === 'questions') jobs.push(loadMeetingQuestions());
  else if (!meetingsState.exportTemplates.length) jobs.push(loadExportTemplates().catch(() => []));
  await Promise.all(jobs);
}

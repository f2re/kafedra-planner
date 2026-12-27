import { AppError } from '../../core/src/errors.mjs';
import { agendaHintTarget } from '../../protocols/src/agenda-hints.mjs';
import { updateMeeting } from '../../protocols/src/meeting-core.mjs';
import { visibleSourceSql } from '../../work-management/src/visibility.mjs';

// All other issues have their own editors. Recognizing a word in an issue code
// (such as protocol_year_mismatch) is not enough to authorize a field write.
export function meetingReviewField(issueCode) {
  if (issueCode === 'meeting_date_missing' || issueCode === 'missing_meeting_date') return 'meetingDate';
  if (issueCode === 'protocol_number_missing' || issueCode === 'missing_protocol_number') return 'protocolNumber';
  return null;
}

export function listReviewItems(database, workspaceId, status = 'open', limit = 200) {
  const actualStatus = (typeof status === 'object' && status !== null) ? (status.status || 'open') : (status || 'open');
  const actualLimit = (typeof status === 'object' && status !== null) ? (status.limit || limit || 200) : (limit || 200);
  return database.all(`
    SELECT r.*,
      CASE
        WHEN r.source_kind = 'document_version' THEN (
          SELECT d.id FROM document_versions dv JOIN documents d ON d.id = dv.document_id WHERE dv.id = r.source_id
        )
        WHEN r.source_kind = 'meeting' THEN (
          SELECT d.id FROM meetings m JOIN document_versions dv ON dv.id = m.source_document_version_id JOIN documents d ON d.id = dv.document_id WHERE m.id = r.source_id
        )
        ELSE NULL
      END AS document_id,
      CASE
        WHEN r.source_kind = 'document_version' THEN (
          SELECT COALESCE(dv.original_name, d.title) FROM document_versions dv JOIN documents d ON d.id = dv.document_id WHERE dv.id = r.source_id
        )
        WHEN r.source_kind = 'meeting' THEN (
          SELECT COALESCE(m.title, 'Заседание кафедры') FROM meetings m WHERE m.id = r.source_id
        )
        ELSE NULL
      END AS document_name,
      CASE
        WHEN r.source_kind = 'document_version' THEN (
          SELECT substr(dv.extracted_text, 1, 1500) FROM document_versions dv WHERE dv.id = r.source_id
        )
        WHEN r.source_kind = 'meeting' THEN (
          SELECT substr(dv.extracted_text, 1, 1500) FROM meetings m JOIN document_versions dv ON dv.id = m.source_document_version_id WHERE m.id = r.source_id
        )
        ELSE NULL
      END AS source_excerpt,
      CASE
        WHEN r.source_kind = 'document_version' THEN (
          SELECT dv.preview_status FROM document_versions dv WHERE dv.id = r.source_id
        )
        WHEN r.source_kind = 'meeting' THEN (
          SELECT dv.preview_status FROM meetings m JOIN document_versions dv ON dv.id = m.source_document_version_id WHERE m.id = r.source_id
        )
        ELSE NULL
      END AS preview_status,
      CASE
        WHEN r.source_kind = 'meeting' THEN r.source_id
        WHEN r.source_kind = 'document_version' THEN (
          SELECT CASE WHEN count(*) = 1 THEN min(m.id) END FROM meetings m
          WHERE m.source_document_version_id = r.source_id AND m.workspace_id = r.workspace_id
        )
        ELSE NULL
      END AS meeting_id,
      CASE WHEN r.source_kind = 'assignment' THEN (
        SELECT a.directive_id FROM assignments a
        WHERE a.workspace_id = r.workspace_id AND a.id = r.source_id
      ) WHEN r.source_kind = 'document_version' AND r.issue_code = 'directive_assignments_missing' THEN (
        SELECT d.id FROM directives d
        WHERE d.workspace_id = r.workspace_id AND d.source_document_version_id = r.source_id
      ) END AS directive_id
    FROM review_items r
    WHERE r.workspace_id = ? AND r.status = ?
      AND (r.status <> 'open' OR ${visibleSourceSql})
    ORDER BY CASE r.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, r.created_at DESC
    LIMIT ?
  `, workspaceId, actualStatus, actualLimit).map(item => ({
    ...item,
    agendaHint: agendaHintTarget(database, workspaceId, item),
    repairField: item.meeting_id ? meetingReviewField(item.issue_code) : null
  }));
}

function applyMissingField(database, workspaceId, review, resolution, actorPersonId, now) {
  const field = meetingReviewField(review.issue_code);
  if (!field || !['meeting', 'document_version'].includes(review.source_kind)) {
    throw new AppError('review_field_unsupported', 'Откройте исходную запись для исправления этого вопроса.', 409);
  }
  const value = typeof resolution.appliedValue === 'string' ? resolution.appliedValue.trim() : '';
  if (!value || value.length > 100 || /[\r\n]/u.test(value)) {
    throw new AppError('review_value_invalid', 'Укажите корректное значение поля.', 400);
  }
  const meetings = database.all(`
    SELECT m.id, m.meeting_date, m.protocol_number
    FROM meetings m
    LEFT JOIN document_versions v ON v.id = m.source_document_version_id
    LEFT JOIN documents d ON d.id = v.document_id
    WHERE m.workspace_id = ?
      AND ${review.source_kind === 'meeting' ? 'm.id' : 'm.source_document_version_id'} = ?
      AND (m.source_document_version_id IS NULL OR
        (d.workspace_id = m.workspace_id AND d.lifecycle_status = 'active' AND d.current_version_id = v.id))
    LIMIT 2
  `, workspaceId, review.source_id);
  if (meetings.length !== 1) {
    throw new AppError('review_meeting_unavailable', 'Не удалось однозначно определить действующее заседание. Откройте протокол.', 409);
  }
  const meeting = meetings[0];
  const column = field === 'meetingDate' ? 'meeting_date' : 'protocol_number';
  if (meeting[column] && meeting[column] !== value) {
    throw new AppError('review_value_conflict', 'Уже сохранено другое значение. Проверьте карточку заседания.', 409);
  }
  try {
    const updated = updateMeeting(database, workspaceId, meeting.id, { [field]: value }, actorPersonId, now, review.id);
    if (updated[column] !== value) throw new AppError('review_not_applied', 'Поле не изменилось. Проверьте заседание.', 409);
  } catch (error) {
    if (error.code === 'meeting_date_invalid') throw new AppError(error.code, 'Укажите существующую дату заседания.', 400);
    if (error.code === 'meeting_duplicate') throw new AppError(error.code, 'Заседание с такими реквизитами уже есть.', 409);
    throw error;
  }
  return { action: 'applied', meetingId: meeting.id, field, appliedValue: value, actorPersonId,
    resolvedVia: resolution.resolvedVia === 'ai_assistant_bulk' ? 'ai_assistant_bulk' : 'review' };
}

export function resolveReviewItem(database, workspaceId, reviewId, resolution = {}, actorPersonId = null) {
  return database.transaction(() => {
    const now = new Date().toISOString();
    const review = database.get(`SELECT * FROM review_items r
      WHERE r.id = ? AND r.workspace_id = ? AND r.status = 'open' AND ${visibleSourceSql}`, reviewId, workspaceId);
    if (!review) return false;

    const apply = resolution?.action !== 'acknowledged'
      && (resolution?.action === 'applied' || Object.hasOwn(resolution || {}, 'appliedValue'));
    const record = apply
      ? applyMissingField(database, workspaceId, review, resolution, actorPersonId, now)
      : { action: 'acknowledged', actorPersonId, comment: resolution?.comment };

    // The meeting editor may already have closed this exact review as part of
    // the same transaction. Preserve the value and its origin in either case.
    const result = database.run(`
      UPDATE review_items SET status = 'resolved', resolved_at = ?, resolution_json = ?
      WHERE id = ? AND workspace_id = ?
    `, now, JSON.stringify(record), reviewId, workspaceId);
    return result.changes > 0;
  });
}

import { AppError } from '../../../packages/core/src/errors.mjs';
import { canReadSearchResult, resolveObjectAccess } from '../../../packages/access-control/src/service.mjs';
import {
  addAgendaItem,
  analyzeMeetingTemplate,
  archiveMeetingTemplateCatalogEntry,
  assertMeetingTemplateCatalogSelectable,
  createMeeting,
  deleteAgendaItem,
  enrichMeetingDocumentTemplateMetadata,
  exportMeetingQuestions,
  generateMeetingDocument,
  getMeeting,
  getMeetingSettings,
  listAgendaSources,
  listMeetingQuestionYears,
  listMeetingQuestions,
  listMeetingTemplateCatalog,
  listMeetings,
  listMeetingLinks,
  listProtocolImports,
  listQuestionExportTemplates,
  meetingSettingsResources,
  meetingTemplateImpact,
  moveAgendaItem,
  transferAgendaItem,
  registerMeetingTemplateCatalogEntry,
  restoreMeetingTemplateCatalogEntry,
  saveMeetingSettings,
  saveMeetingTemplateProfile,
  setMeetingTemplateDefault,
  syncMeetingTemplateCatalog,
  syncMeetingTemplateDefaults,
  testMeetingTemplateCatalogEntry,
  updateAgendaItem,
  updateMeeting,
  uploadMeetingTemplate
} from '../../../packages/protocols/src/meetings.mjs';
import { analyzeTemplateWithLlama } from '../../../packages/ai/src/llama-client.mjs';
import { loadLlmSettings } from '../../../packages/ai/src/llm-config-store.mjs';
import { readJson, sendJson } from './http-utils.mjs';

function workspaceOf(database, request) {
  if (request.auth?.workspaceId) {
    const workspace = database.get('SELECT * FROM workspaces WHERE id = ?', request.auth.workspaceId);
    if (workspace) return workspace;
  }
  const requested = request.headers['x-workspace-id'];
  if (typeof requested === 'string') {
    const workspace = database.get('SELECT * FROM workspaces WHERE id = ? OR code = ?', requested, requested);
    if (workspace) return workspace;
  }
  const workspace = database.get('SELECT * FROM workspaces ORDER BY created_at LIMIT 1');
  if (!workspace) throw new AppError('workspace_not_initialized', 'Рабочее пространство не создано.', 500);
  return workspace;
}

function mappedError(cause) {
  if (cause instanceof AppError) return cause;
  const code = String(cause?.code || cause?.message || cause);
  const messages = {
    meeting_settings_incomplete: ['Сначала укажите шаблоны, кворум, председателя и секретаря в настройках заседаний.', 409],
    meeting_quorum_invalid: ['Кворум должен быть целым числом больше нуля.', 400],
    meeting_chairperson_invalid: ['Выберите действующего сотрудника в качестве председателя.', 400],
    meeting_secretary_invalid: ['Выберите действующего сотрудника в качестве секретаря.', 400],
    meeting_template_not_found: ['Выбранный шаблон не найден.', 404],
    meeting_template_name_required: ['Передайте имя DOCX-шаблона.', 400],
    meeting_template_kind_invalid: ['Не удалось определить назначение шаблона.', 400],
    meeting_template_must_be_docx: ['Не удалось прочитать DOCX. Проверьте, что файл открывается в Word или LibreOffice.', 400],
    meeting_template_agenda_marker_required: ['В совместимом старом шаблоне нужен отдельный абзац {{AGENDA}}.', 422],
    meeting_template_marker_loop: ['Шаблон содержит некорректное повторение служебного маркера.', 422],
    meeting_template_bindings_required: ['Назначьте хотя бы одно поле в документе.', 400],
    meeting_template_bindings_too_many: ['В одном профиле слишком много назначений полей.', 400],
    meeting_template_field_invalid: ['Выбрано неизвестное поле шаблона.', 400],
    meeting_template_field_duplicate: ['Одно поле нельзя назначить двум местам одновременно.', 409],
    meeting_template_locator_stale: ['Документ изменился или выбранное место больше не существует. Повторно откройте шаблон.', 409],
    meeting_template_structure_changed: ['Структура DOCX изменилась после открытия. Повторите анализ текущей версии.', 409],
    meeting_template_range_invalid: ['Выделенный диапазон текста некорректен.', 400],
    meeting_template_ranges_overlap: ['Назначенные поля пересекаются. Уточните выделение.', 409],
    meeting_template_repeat_required: ['Назначьте поля одного вопроса повестки, чтобы определить повторяемый блок.', 422],
    meeting_template_repeat_invalid: ['Повторяемый блок больше не соответствует документу.', 409],
    meeting_template_repeat_incompatible: ['Поля вопроса должны находиться в одной строке таблицы либо в непрерывной группе абзацев.', 422],
    meeting_template_profile_incomplete: ['Шаблон ещё не готов: назначьте все обязательные поля и повторяемый вопрос.', 409],
    meeting_template_catalog_not_found: ['Шаблон не найден в библиотеке.', 404],
    meeting_template_catalog_archived: ['Этот шаблон находится в архиве. Сначала восстановите его.', 409],
    meeting_template_replacement_invalid: ['Для замены нужен другой готовый активный шаблон того же вида.', 400],
    meeting_template_default_archive_requires_replacement: ['Перед архивированием основного шаблона выберите другой готовый шаблон того же вида.', 409],
    meeting_template_archive_reason_required: ['Укажите причину архивирования шаблона.', 400],
    meeting_date_required: ['Укажите дату заседания.', 400],
    meeting_date_invalid: ['Укажите корректную дату заседания.', 400],
    meeting_protocol_number_required: ['Укажите номер протокола.', 400],
    meeting_title_required: ['Укажите название заседания.', 400],
    meeting_duplicate: ['Заседание с таким номером протокола на эту дату уже существует.', 409],
    meeting_not_found: ['Заседание не найдено.', 404],
    agenda_stale: ['Повестка изменилась. Скопируйте свою правку и заново откройте вопрос.', 409],
    agenda_title_required: ['Укажите текст вопроса повестки.', 400],
    agenda_due_date_invalid: ['Укажите корректный срок решения.', 400],
    agenda_source_not_found: ['Исходная задача или пункт плана не найдены.', 404],
    agenda_source_duplicate: ['Этот пункт уже включён в повестку данного заседания.', 409],
    agenda_item_not_found: ['Вопрос повестки не найден.', 404],
    agenda_transfer_target_required: ['Выберите заседание назначения.', 400],
    agenda_transfer_request_invalid: ['Откройте перенос вопроса заново.', 400],
    agenda_transfer_same_meeting: ['Выберите другое заседание.', 400],
    agenda_transfer_conflict: ['Вопрос уже перемещён. Обновите заседание перед новым переносом.', 409],
    agenda_transfer_request_conflict: ['Этот перенос уже выполнен с другим назначением. Откройте вопрос заново.', 409],
    agenda_move_invalid: ['Не удалось изменить порядок вопроса.', 400],
    protocol_import_year_invalid: ['Укажите календарный год от 2000 до 2100.', 400],
    meeting_document_kind_invalid: ['Можно сформировать только протокол или выписку.', 400],
    meeting_document_items_required: ['Отметьте хотя бы один вопрос для выписки.', 400],
    meeting_document_item_invalid: ['Один из выбранных вопросов не относится к этому заседанию.', 400],
    meeting_agenda_empty: ['Добавьте хотя бы один вопрос повестки.', 409],
    export_format_invalid: ['Поддерживаются форматы XLSX, CSV и DOCX.', 400],
    meeting_template_file_missing: ['Файл шаблона DOCX не найден на диске.', 404]
  };
  const [message, status] = messages[code] || ['Не удалось выполнить операцию с заседанием.', 500];
  return new AppError(code, message, status);
}

function meetingWithTemplateMetadata(database, meeting) {
  if (!meeting) return meeting;
  return {
    ...meeting,
    documents: enrichMeetingDocumentTemplateMetadata(database, meeting.documents || [])
  };
}

function canReadMeeting(database, workspaceId, context, meeting) {
  if (!context?.enabled) return true;
  if (!context?.authenticated) return false;
  if (context.role === 'admin') return true;
  if (meeting?.source_document_id) {
    return resolveObjectAccess(database, workspaceId, context, 'document', meeting.source_document_id, 'read').allowed;
  }
  const meetingId = meeting?.meeting_id || meeting?.id;
  if (meetingId && canReadSearchResult(database, workspaceId, context, { source_kind: 'meeting', source_id: meetingId })) {
    return true;
  }
  return Boolean(context.personId && [
    meeting?.created_by_person_id,
    meeting?.chairperson_person_id,
    meeting?.secretary_person_id
  ].includes(context.personId));
}

function accessibleExportTemplates(database, workspaceId, context) {
  return listQuestionExportTemplates(database, workspaceId).filter((template) => {
    if (template.kind !== 'custom' || !context?.enabled) return true;
    if (!template.documentId) return false;
    return resolveObjectAccess(database, workspaceId, context, 'document', template.documentId, 'read').allowed;
  });
}

function safeDispositionFileName(value) {
  const fallback = String(value || 'export')
    .replace(/[\u0000-\u001f"\\/;]+/g, '_')
    .slice(0, 180) || 'export';
  return {
    ascii: fallback.replace(/[^\x20-\x7e]/g, '_'),
    encoded: encodeURIComponent(fallback).replaceAll("'", '%27')
  };
}

function sendBinaryDownload(response, { buffer, mediaType, fileName }) {
  const name = safeDispositionFileName(fileName);
  response.writeHead(200, {
    'content-type': mediaType,
    'content-length': String(buffer.length),
    'cache-control': 'private, no-store',
    'content-disposition': `attachment; filename="${name.ascii}"; filename*=UTF-8''${name.encoded}`,
    'x-content-type-options': 'nosniff'
  });
  response.end(buffer);
}

export function createMeetingsRouter({ database, config }) {
  return async function routeMeetings(request, response, url) {
    const method = request.method || 'GET';
    const path = url.pathname;
    const isQuestionsPath = path === '/api/meetings/questions'
      || path === '/api/meetings/export-templates'
      || path === '/api/meetings/questions/export';
    const meetingMatch = isQuestionsPath ? null : path.match(/^\/api\/meetings\/([^/]+)$/u);
    const agendaCollectionMatch = path.match(/^\/api\/meetings\/([^/]+)\/agenda$/u);
    const agendaItemMatch = path.match(/^\/api\/meetings\/([^/]+)\/agenda\/([^/]+)$/u);
    const agendaMoveMatch = path.match(/^\/api\/meetings\/([^/]+)\/agenda\/([^/]+)\/move$/u);
    const agendaTransferMatch = path.match(/^\/api\/meetings\/([^/]+)\/agenda\/([^/]+)\/transfer$/u);
    const documentsMatch = path.match(/^\/api\/meetings\/([^/]+)\/documents$/u);
    const templateAnalysisMatch = path.match(/^\/api\/meeting-templates\/([^/]+)\/analysis$/u);
    const templateProfilesMatch = path.match(/^\/api\/meeting-templates\/([^/]+)\/profiles$/u);
    const templateAiAnalysisMatch = path.match(/^\/api\/meeting-templates\/([^/]+)\/ai-analysis$/u);
    const libraryActionMatch = path.match(/^\/api\/meeting-template-library\/([^/]+)\/(default|impact|archive|restore|test)$/u);
    const recognized = path === '/api/meeting-settings'
      || path === '/api/meeting-agenda-sources'
      || path === '/api/meeting-links'
      || path === '/api/meeting-templates'
      || path === '/api/meeting-template-library'
      || path === '/api/protocol-imports'
      || path === '/api/meetings'
      || isQuestionsPath
      || meetingMatch || agendaCollectionMatch || agendaItemMatch || agendaMoveMatch || agendaTransferMatch || documentsMatch
      || templateAnalysisMatch || templateProfilesMatch || templateAiAnalysisMatch || libraryActionMatch;
    if (!recognized) return false;

    const workspace = workspaceOf(database, request);
    const actorPersonId = request.auth?.personId || null;

    try {
      const target = meetingMatch || agendaCollectionMatch || agendaItemMatch || agendaMoveMatch || agendaTransferMatch || documentsMatch;
      if (target && database.get(`SELECT 1 FROM meetings m
        JOIN document_versions v ON v.id = m.source_document_version_id JOIN documents d ON d.id = v.document_id
        WHERE m.workspace_id = ? AND m.id = ? AND d.lifecycle_status <> 'active'`, workspace.id, decodeURIComponent(target[1]))) {
        throw new AppError('meeting_source_inactive', 'Сначала восстановите протокол в разделе загрузок.', 409);
      }
      if (method === 'GET' && path === '/api/meeting-settings') {
        listMeetingTemplateCatalog(database, workspace.id);
        return sendJson(response, 200, {
          settings: getMeetingSettings(database, workspace.id),
          resources: meetingSettingsResources(database, workspace.id)
        });
      }
      if (method === 'PUT' && path === '/api/meeting-settings') {
        const body = await readJson(request);
        assertMeetingTemplateCatalogSelectable(database, workspace.id, body?.protocolTemplateVersionId, 'protocol');
        assertMeetingTemplateCatalogSelectable(database, workspace.id, body?.extractTemplateVersionId, 'extract');
        const settings = saveMeetingSettings(database, workspace.id, body, actorPersonId);
        syncMeetingTemplateDefaults(database, workspace.id, settings);
        return sendJson(response, 200, { settings, resources: meetingSettingsResources(database, workspace.id) });
      }
      if (method === 'POST' && path === '/api/meeting-templates') {
        const encodedName = String(request.headers['x-file-name'] || '').trim();
        if (!encodedName) throw mappedError(Object.assign(new Error('meeting_template_name_required'), { code: 'meeting_template_name_required' }));
        let originalName = encodedName;
        try { originalName = decodeURIComponent(encodedName); } catch {}
        const kind = String(url.searchParams.get('kind') || '');
        const uploaded = await uploadMeetingTemplate(database, config, workspace.id, request, {
          kind,
          originalName,
          actorPersonId
        });
        uploaded.catalog = registerMeetingTemplateCatalogEntry(database, workspace.id, uploaded, {
          kind,
          seriesId: url.searchParams.get('seriesId'),
          displayName: url.searchParams.get('displayName') || originalName,
          actorPersonId
        });
        return sendJson(response, uploaded.duplicateRequest ? 200 : 201, uploaded);
      }
      if (method === 'GET' && path === '/api/meeting-template-library') {
        return sendJson(response, 200, {
          items: listMeetingTemplateCatalog(database, workspace.id, {
            includeArchived: url.searchParams.get('includeArchived') === '1',
            kind: url.searchParams.get('kind') || null
          })
        });
      }
      if (libraryActionMatch) {
        const catalogId = decodeURIComponent(libraryActionMatch[1]);
        const action = libraryActionMatch[2];
        if (method === 'GET' && action === 'impact') {
          return sendJson(response, 200, meetingTemplateImpact(database, workspace.id, catalogId));
        }
        if (method === 'POST' && action === 'default') {
          return sendJson(response, 200, setMeetingTemplateDefault(database, workspace.id, catalogId, actorPersonId));
        }
        if (method === 'POST' && action === 'archive') {
          const body = await readJson(request);
          return sendJson(response, 200, archiveMeetingTemplateCatalogEntry(database, workspace.id, catalogId, body, actorPersonId));
        }
        if (method === 'POST' && action === 'restore') {
          return sendJson(response, 200, restoreMeetingTemplateCatalogEntry(database, workspace.id, catalogId, actorPersonId));
        }
        if (method === 'POST' && action === 'test') {
          const result = await testMeetingTemplateCatalogEntry(database, config, workspace.id, catalogId, actorPersonId);
          return sendJson(response, result.duplicateRequest ? 200 : 201, result);
        }
      }
      if (templateAnalysisMatch && method === 'GET') {
        const versionId = decodeURIComponent(templateAnalysisMatch[1]);
        const kind = String(url.searchParams.get('kind') || '');
        return sendJson(response, 200, await analyzeMeetingTemplate(database, workspace.id, versionId, kind));
      }
      if (templateAiAnalysisMatch && method === 'POST') {
        const versionId = decodeURIComponent(templateAiAnalysisMatch[1]);
        const kind = String(url.searchParams.get('kind') || '');
        const analysis = await analyzeMeetingTemplate(database, workspace.id, versionId, kind);
        const llmConfig = config?.dataDir ? { ...config, ...loadLlmSettings(config.dataDir, config) } : config;
        const aiResult = await analyzeTemplateWithLlama({ config: llmConfig, analysis });
        return sendJson(response, 200, aiResult);
      }
      if (templateProfilesMatch && method === 'POST') {
        const versionId = decodeURIComponent(templateProfilesMatch[1]);
        const kind = String(url.searchParams.get('kind') || '');
        const body = await readJson(request);
        const profile = await saveMeetingTemplateProfile(
          database, config, workspace.id, versionId, kind, body, actorPersonId
        );
        syncMeetingTemplateCatalog(database, workspace.id, versionId, kind);
        return sendJson(response, profile.duplicateRequest ? 200 : 201, profile);
      }
      if (method === 'GET' && path === '/api/meeting-agenda-sources') {
        return sendJson(response, 200, {
          items: listAgendaSources(database, workspace.id, url.searchParams.get('q') || '', url.searchParams.get('limit') || 500)
        });
      }
      if (method === 'GET' && path === '/api/meeting-links') {
        const sourceKind = String(url.searchParams.get('sourceKind') || '');
        const sourceIds = String(url.searchParams.get('sourceIds') || '').split(',').map((value) => value.trim()).filter(Boolean);
        return sendJson(response, 200, { items: listMeetingLinks(database, workspace.id, sourceKind, sourceIds) });
      }
      if (method === 'GET' && path === '/api/protocol-imports') {
        return sendJson(response, 200, listProtocolImports(
          database,
          workspace.id,
          url.searchParams.get('year'),
          url.searchParams.get('limit') || 500
        ));
      }
      if (method === 'GET' && path === '/api/meetings/questions') {
        const canRead = (row) => canReadMeeting(database, workspace.id, request.auth, row);
        const questions = listMeetingQuestions(database, workspace.id, {
          year: url.searchParams.get('year'),
          q: url.searchParams.get('q') || '',
          decisionState: url.searchParams.get('decisionState') || 'all',
          meetingId: url.searchParams.get('meetingId') || '',
          from: url.searchParams.get('from') || '',
          to: url.searchParams.get('to') || '',
          limit: url.searchParams.get('limit') || 2000,
          canRead
        });
        const years = listMeetingQuestionYears(database, workspace.id, canRead);
        const templates = accessibleExportTemplates(database, workspace.id, request.auth);
        return sendJson(response, 200, {
          questions,
          total: questions.length,
          years,
          templates
        });
      }
      if (method === 'GET' && path === '/api/meetings/export-templates') {
        return sendJson(response, 200, {
          templates: accessibleExportTemplates(database, workspace.id, request.auth)
        });
      }
      if (method === 'POST' && path === '/api/meetings/questions/export') {
        const body = await readJson(request);
        const rawTemplateId = String(body?.templateId || '').trim();
        const templateVersionId = String(body?.templateVersionId || '').trim()
          || (rawTemplateId.startsWith('custom:') ? rawTemplateId.slice('custom:'.length) : '');
        if (templateVersionId && request.auth?.enabled) {
          const templateDoc = database.get(`
            SELECT d.id AS document_id
            FROM document_versions dv
            JOIN documents d ON d.id = dv.document_id
            WHERE d.workspace_id = ? AND dv.id = ?
          `, workspace.id, templateVersionId);
          if (templateDoc && !resolveObjectAccess(database, workspace.id, request.auth, 'document', templateDoc.document_id, 'read').allowed) {
            throw new AppError('object_access_forbidden', 'Нет доступа к выбранному шаблону.', 403);
          }
        }
        const canRead = (row) => canReadMeeting(database, workspace.id, request.auth, row);
        const exported = await exportMeetingQuestions(database, workspace.id, {
          ...body,
          actorPersonId,
          canRead,
          accessibleQuestionIds: canRead
        });
        sendBinaryDownload(response, exported);
        return true;
      }
      if (method === 'GET' && path === '/api/meetings') {
        const items = listMeetings(database, workspace.id, {
          year: url.searchParams.get('year'),
          query: url.searchParams.get('q'),
          status: url.searchParams.get('status'),
          hasReviews: url.searchParams.get('hasReviews'),
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          limit: url.searchParams.get('limit') || 200
        }).filter((row) => canReadMeeting(database, workspace.id, request.auth, row));
        return sendJson(response, 200, { items });
      }
      if (method === 'POST' && path === '/api/meetings') {
        const body = await readJson(request);
        return sendJson(response, 201, meetingWithTemplateMetadata(database, createMeeting(database, workspace.id, body, actorPersonId)));
      }
      if (meetingMatch) {
        const meetingId = decodeURIComponent(meetingMatch[1]);
        if (method === 'GET') {
          const meeting = meetingWithTemplateMetadata(database, getMeeting(database, workspace.id, meetingId));
          if (!meeting) throw mappedError(Object.assign(new Error('meeting_not_found'), { code: 'meeting_not_found' }));
          if (!canReadMeeting(database, workspace.id, request.auth, meeting)) {
            throw new AppError('object_access_forbidden', 'Нет доступа к этому заседанию.', 403);
          }
          return sendJson(response, 200, meeting);
        }
        if (method === 'PATCH') {
          const body = await readJson(request);
          return sendJson(response, 200, meetingWithTemplateMetadata(database, updateMeeting(database, workspace.id, meetingId, body, actorPersonId)));
        }
      }
      if (agendaCollectionMatch && method === 'POST') {
        const meetingId = decodeURIComponent(agendaCollectionMatch[1]);
        const body = await readJson(request);
        return sendJson(response, 201, meetingWithTemplateMetadata(database, addAgendaItem(database, workspace.id, meetingId, body, actorPersonId)));
      }
      if (agendaTransferMatch && method === 'POST') {
        const result = transferAgendaItem(database, workspace.id,
          decodeURIComponent(agendaTransferMatch[1]), decodeURIComponent(agendaTransferMatch[2]),
          await readJson(request), actorPersonId);
        return sendJson(response, 200, {
          ...result,
          sourceMeeting: meetingWithTemplateMetadata(database, result.sourceMeeting),
          targetMeeting: meetingWithTemplateMetadata(database, result.targetMeeting)
        });
      }
      if (agendaMoveMatch && method === 'POST') {
        const meetingId = decodeURIComponent(agendaMoveMatch[1]);
        const itemId = decodeURIComponent(agendaMoveMatch[2]);
        const body = await readJson(request);
        return sendJson(response, 200, meetingWithTemplateMetadata(database, moveAgendaItem(
          database, workspace.id, meetingId, itemId, String(body?.direction || ''), actorPersonId
        )));
      }
      if (agendaItemMatch) {
        const meetingId = decodeURIComponent(agendaItemMatch[1]);
        const itemId = decodeURIComponent(agendaItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJson(request);
          return sendJson(response, 200, meetingWithTemplateMetadata(database, updateAgendaItem(database, workspace.id, meetingId, itemId, body, actorPersonId)));
        }
        if (method === 'DELETE') {
          return sendJson(response, 200, meetingWithTemplateMetadata(database, deleteAgendaItem(database, workspace.id, meetingId, itemId, actorPersonId)));
        }
      }
      if (documentsMatch && method === 'POST') {
        const meetingId = decodeURIComponent(documentsMatch[1]);
        const body = await readJson(request);
        const generated = await generateMeetingDocument(database, config, workspace.id, meetingId, body, actorPersonId);
        return sendJson(response, generated.duplicateRequest ? 200 : 201, generated);
      }
    } catch (cause) {
      throw mappedError(cause);
    }
    return false;
  };
}

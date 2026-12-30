import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument, requestDocumentReprocess } from '../packages/storage/src/documents.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { createApp } from '../apps/api/src/app.mjs';
import { processDocumentJob } from '../apps/worker/src/processor.mjs';
import { applyProtocolProfileForJob } from '../apps/worker/src/protocol-profile-job.mjs';
import { applyProtocolRecognitionForJob } from '../apps/worker/src/protocol-recognition-job.mjs';
import { updateAgendaItem, deleteAgendaItem, createMeeting, transferAgendaItem, getMeeting } from '../packages/protocols/src/meetings.mjs';
import { writeZipArchive } from '../packages/plan-docx/src/archive.mjs';
import { listTemplates, applyMatchingTemplates } from '../packages/templates/src/service.mjs';
const sample=await readFile(new URL('./fixtures/protocol-separate-agenda.txt',import.meta.url),'utf8');
const logger={debug(){},info(){},warn(){},error(){}};
const sha=(bytes)=>createHash('sha256').update(bytes).digest('hex');

async function fixture(run) {
  const dir=await mkdtemp(join(tmpdir(),'kafedra-protocol-batch-'));
  const config=loadConfig({KAFEDRA_DATA_DIR:dir,KAFEDRA_AUTH_ENABLED:'false',KAFEDRA_PREVIEW_ENABLED:'false',KAFEDRA_OCR_ENABLED:'false'});
  await Promise.all([mkdir(config.blobDir,{recursive:true}),mkdir(config.tempDir,{recursive:true})]);
  const db=new Database(join(dir,'test.sqlite3'),{migrationsDir:resolve('migrations')});const workspace=ensureDefaultWorkspace(db);
  const server=createApp({database:db,config,logger});server.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`;
  const api=async(path,body,method='POST')=>{const response=await fetch(base+path,body===undefined?{}:{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  async function process(record,finish=true) {
    const payload={documentId:record.documentId,versionId:record.versionId,requestedType:'protocol',reprocess:Boolean(record.reprocess)};
    const job={kind:'process_document',payload_json:JSON.stringify(payload)};
    await processDocumentJob(db,payload,logger,config);await applyProtocolProfileForJob(db,job,logger);
    if(finish)applyProtocolRecognitionForJob(db,job,logger);
    db.run("UPDATE jobs SET status='completed' WHERE id=?",record.jobId);return job;
  }
  async function ingest(text,name='sample.txt',format='text',finish=true) {
    const file=join(dir,name);
    if(format==='docx') {
      const xml=(value)=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      const paragraphs=text.split('\n').filter((line)=>!line.includes('|')).map((line)=>`<w:p><w:r><w:t xml:space="preserve">${xml(line)}</w:t></w:r></w:p>`).join('');
      const table=`<w:tbl>${text.split('\n').filter((line)=>line.includes('|')).map((line)=>`<w:tr>${line.split('|').map((cell)=>`<w:tc><w:p><w:r><w:t>${xml(cell.trim())}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
      await writeZipArchive(file,{'[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
        'word/document.xml':`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}${table}<w:sectPr/></w:body></w:document>`});
    }else await writeFile(file,text);
    const bytes=await readFile(file);
    const record=registerDocument(db,{workspaceId:workspace.id,title:name,originalName:name,mediaType:format==='docx'?'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'text/plain',detectedFormat:format,requestedType:'protocol',idempotencyKey:`protocol-year:2026:${sha(bytes)}`,blob:{sha256:sha(bytes),sizeBytes:bytes.length,storagePath:file}});
    await process(record,finish);return {...record,path:file};
  }
  async function reprocess(record,finish=true) {const requested=requestDocumentReprocess(db,{workspaceId:workspace.id,documentId:record.documentId});return process({...requested,reprocess:true},finish);}
  const tools=async(record)=>(await api(`/api/protocol-imports/tools?documentId=${record.documentId}&text=1`)).body;
  const correct=async(record,fields)=>{const current=await tools(record);return api(`/api/protocol-imports/${record.documentId}/correction`,{documentVersionId:current.documentVersionId,expectedUpdatedAt:current.updatedAt,fields},'PATCH');};
  try {await run({db,workspace,api,ingest,reprocess,tools,correct,dir,config});}
  finally {server.closeAllConnections();await new Promise((resolve)=>server.close(resolve));db.close();await rm(dir,{recursive:true,force:true});}
}

test('реальный DOCX и TXT: весь документ, подписи в таблице, частичная правка и пагинация',()=>fixture(async({db,workspace,api,ingest,tools,correct})=>{
  const first=await ingest(sample,'sample25.docx','docx');const second=await ingest(sample.replace('№ 25','№ 26'),'sample26.txt');
  const one=(await api('/api/protocol-imports?year=2026&limit=1&offset=0')).body;
  const two=(await api('/api/protocol-imports?year=2026&limit=1&offset=1')).body;
  assert.equal(one.hasMore,true);assert.equal(two.hasMore,false);assert.notEqual(one.items[0].document_id,two.items[0].document_id);
  const view=await tools(first);assert.match(view.dateSource,/00/);assert.equal(view.fields.meetingDate,'');
  let meeting=getMeeting(db,workspace.id,view.meetingId);assert.equal(meeting.agenda.length,3);
  assert.match(meeting.agenda[0].decision_text,/2\) Тематику/);assert.doesNotMatch(meeting.agenda[2].decision_text,/Протокол вел|Образцова/);
  assert.equal((await correct(first,{meetingDate:'2026-07-05',secretary:'Ручная запись'})).status,200);
  assert.equal((await correct(second,{meetingDate:'2026-02-30'})).status,400);
  assert.equal((await tools(first)).fields.secretary,'Ручная запись');assert.equal((await tools(second)).fields.meetingDate,'');
  const stale=await tools(first);await correct(first,{chairperson:'Другой председатель'});
  const conflict=await api(`/api/protocol-imports/${first.documentId}/correction`,{documentVersionId:stale.documentVersionId,expectedUpdatedAt:stale.updatedAt,fields:{secretary:'Устаревшая форма'}},'PATCH');
  assert.equal(conflict.status,409);assert.equal((await tools(first)).fields.secretary,'Ручная запись');
  assert.deepEqual(db.foreignKeyCheck(),[]);assert.equal(db.quickCheck(),true);
}));

test('профиль: readonly preview, идемпотентные версии, новый машинный результат и ручные правки',()=>fixture(async({db,workspace,api,ingest,reprocess,tools,correct})=>{
  const record=await ingest(sample.replaceAll('Решение:','Итоговое заключение:'),'custom.txt');const initial=await tools(record);
  const input={documentId:record.documentId,documentVersionId:record.versionId,name:'Формат кафедры',requiredPhrase:'кафедры',aliases:{decision:['Итоговое заключение']}};
  assert.equal((await api('/api/protocol-imports/recognition',input)).status,200);assert.equal(db.get('SELECT COUNT(*) AS n FROM document_templates').n,0);
  const created=(await api('/api/protocol-imports/recognition',input,'PUT')).body;assert.equal(created.version,1);
  const repeated=(await api('/api/protocol-imports/recognition',input,'PUT')).body;assert.equal(repeated.id,created.id);assert.equal(repeated.duplicateRequest,true);
  assert.equal(listTemplates(db,workspace.id).length,0);
  assert.equal(applyMatchingTemplates(db,{workspaceId:workspace.id,version:{id:record.versionId,original_name:'x'},text:sample}).length,0);
  await correct(record,{meetingDate:'2026-07-05',protocolNumber:'125',secretary:'Ручной секретарь'});
  const question=getMeeting(db,workspace.id,initial.meetingId).agenda[0];
  updateAgendaItem(db,workspace.id,initial.meetingId,question.id,{title:'Ручное название',heardText:'Ручное изложение',decisionText:'Ручное решение'});
  const oldRun=db.get('SELECT * FROM extraction_runs WHERE document_version_id=? ORDER BY started_at DESC,id DESC LIMIT 1',record.versionId);
  const original=await readFile(record.path);await reprocess(record);
  let meeting=getMeeting(db,workspace.id,initial.meetingId);assert.equal(meeting.agenda.length,3);assert.equal(meeting.secretary_raw,'Ручной секретарь');assert.equal(meeting.protocol_number,'125');
  assert.equal(meeting.agenda.find((item)=>item.id===question.id).decision_text,'Ручное решение');
  assert.match(meeting.agenda[2].decision_text,/Рекомендовать/);assert.doesNotMatch(meeting.agenda[2].heard_text,/Итоговое заключение/);
  assert.equal(db.get('SELECT result_json FROM extraction_runs WHERE id=?',oldRun.id).result_json,oldRun.result_json);
  assert.deepEqual(await readFile(record.path),original);assert.equal(db.get('SELECT COUNT(*) AS n FROM document_versions').n,1);
  const counts=()=>({questions:db.get('SELECT COUNT(*) AS n FROM agenda_items').n,decisions:db.get('SELECT COUNT(*) AS n FROM decisions').n,search:db.get('SELECT COUNT(*) AS n FROM search_fragments').n});
  const before=counts();await reprocess(record);assert.deepEqual(counts(),before);
  const next=(await api('/api/protocol-imports/recognition',{...input,profileId:created.id,aliases:{decision:['Итоговое заключение','Заключили']}},'PUT')).body;
  assert.equal(next.version,2);assert.equal(db.get('SELECT status FROM document_templates WHERE id=?',created.id).status,'archived');
  assert.equal((await api('/api/protocol-imports/recognition',{...input,profileId:created.id,name:'Устаревшая правка'},'PUT')).status,409);
}));

test('правка реквизитов закрывает только их проверку; непрочитанные решения ждут применения формата',()=>fixture(async({db,workspace,api,ingest,reprocess,tools,correct})=>{
  const standard=await ingest(sample,'standard.txt');
  const custom=await ingest(sample.replace('№ 25','№ 26').replaceAll('Решение:','Итоговое заключение:'),'custom-review.txt');
  assert.equal((await correct(standard,{meetingDate:'2026-07-05'})).status,200);
  const fields={meetingDate:'2026-07-06',protocolNumber:'26',secretary:'Проверенный секретарь'};
  assert.equal((await correct(custom,fields)).status,200);
  const view=await tools(custom);
  const open=()=>db.all("SELECT * FROM review_items WHERE source_id=? AND status='open' ORDER BY issue_code",custom.versionId);
  assert.equal(open().length,3);
  assert.ok(open().every((row)=>row.issue_code.startsWith('protocol_recognition_question_decision_missing_')));
  assert.ok(getMeeting(db,workspace.id,view.meetingId).agenda.every((item)=>item.decision_text===null));
  assert.equal(db.get('SELECT processing_status FROM document_versions WHERE id=?',custom.versionId).processing_status,'needs_review');
  assert.equal(db.get('SELECT status FROM documents WHERE id=?',custom.documentId).status,'needs_review');
  const preserved=open();
  assert.equal((await correct(custom,fields)).body.duplicateRequest,true);
  assert.deepEqual(open(),preserved);
  assert.deepEqual((await api('/api/protocol-imports?year=2026')).body.summary,
    {total:2,ready:1,needs_review:1,failed:0,processing:0});
  assert.equal((await api('/api/protocol-imports/recognition',{
    documentId:custom.documentId,name:'Решения особого протокола',filenameContains:'custom-review',
    aliases:{decision:['Итоговое заключение']}
  },'PUT')).status,200);
  await reprocess(custom);
  assert.equal(open().length,0);
  const meeting=getMeeting(db,workspace.id,view.meetingId);
  assert.equal(meeting.agenda.length,3);
  assert.ok(meeting.agenda.every((item)=>item.decision_text));
  assert.equal(meeting.secretary_raw,'Проверенный секретарь');
  assert.equal(db.get('SELECT processing_status FROM document_versions WHERE id=?',custom.versionId).processing_status,'processed');
  assert.equal(db.get('SELECT status FROM documents WHERE id=?',custom.documentId).status,'processed');
  assert.deepEqual((await api('/api/protocol-imports?year=2026')).body.summary,
    {total:2,ready:2,needs_review:0,failed:0,processing:0});
}));

test('ручное создание заседания из непрочитанного документа сохраняет проверку отсутствующего текста',()=>fixture(async({db,workspace,api,tools,correct,dir,config})=>{
  const file=join(dir,'unparsed.txt');await writeFile(file,'');
  const record=registerDocument(db,{workspaceId:workspace.id,title:'Непрочитанный протокол',originalName:'unparsed.txt',
    mediaType:'text/plain',detectedFormat:'text',requestedType:'auto',idempotencyKey:`protocol-year:2026:${sha('')}`,
    blob:{sha256:sha(''),sizeBytes:0,storagePath:file}});
  await processDocumentJob(db,{documentId:record.documentId,versionId:record.versionId,requestedType:'auto'},logger,config);
  db.run("UPDATE jobs SET status='completed' WHERE id=?",record.jobId);
  assert.equal((await tools(record)).meetingId,null);
  const emptyReview=db.get("SELECT * FROM review_items WHERE source_id=? AND issue_code='empty_text'",record.versionId);
  assert.equal(emptyReview.status,'open');
  assert.equal((await correct(record,{meetingDate:'2026-07-07',protocolNumber:'27'})).status,200);
  const view=await tools(record);
  assert.ok(view.meetingId);
  assert.equal(view.fields.meetingDate,'2026-07-07');
  assert.equal(view.fields.protocolNumber,'27');
  assert.deepEqual(db.get('SELECT * FROM review_items WHERE id=?',emptyReview.id),emptyReview);
  assert.equal(db.get('SELECT processing_status FROM document_versions WHERE id=?',record.versionId).processing_status,'needs_review');
  assert.equal(db.get('SELECT status FROM documents WHERE id=?',record.documentId).status,'needs_review');
  assert.deepEqual((await api('/api/protocol-imports?year=2026')).body.summary,
    {total:1,ready:0,needs_review:1,failed:0,processing:0});
}));

test('повтор после переноса и удаления не возвращает вопросы и не закрывает чужую проверку',()=>fixture(async({db,workspace,api,ingest,reprocess,tools})=>{
  const record=await ingest(sample.replaceAll('Решение:','Неизвестный итог:'),'unresolved.txt');const view=await tools(record);
  const source=getMeeting(db,workspace.id,view.meetingId);const target=createMeeting(db,workspace.id,{protocolNumber:'target',meetingDate:'2026-10-01'});
  const moved=source.agenda[0];transferAgendaItem(db,workspace.id,source.id,moved.id,{targetMeetingId:target.id,requestId:'recognition-transfer'});
  deleteAgendaItem(db,workspace.id,source.id,source.agenda[1].id);
  await reprocess(record);
  assert.equal(getMeeting(db,workspace.id,source.id).agenda.length,1);assert.equal(getMeeting(db,workspace.id,target.id).agenda[0].id,moved.id);
  assert.ok(db.get("SELECT id FROM review_items WHERE status='open' AND json_extract(context_json,'$.agendaId')=? AND issue_code LIKE 'protocol_recognition_%'",moved.id));
}));

test('ошибка записи итогового разбора откатывает только его транзакцию и допускает безопасный повтор',()=>fixture(async({db,api,ingest,reprocess,tools})=>{
  const record=await ingest(sample.replaceAll('Решение:','Итоговое заключение:'),'rollback.txt');
  await api('/api/protocol-imports/recognition',{documentId:record.documentId,name:'Формат',requiredPhrase:'кафедры',aliases:{decision:['Итоговое заключение']}},'PUT');
  const job=await reprocess(record,false);const before=db.all('SELECT * FROM agenda_items');const decisions=db.all('SELECT * FROM decisions');
  const original=db.run.bind(db);db.run=(sql,...args)=>{if(sql.startsWith('UPDATE extraction_runs SET result_json='))throw new Error('forced-recognition-failure');return original(sql,...args);};
  assert.throws(()=>applyProtocolRecognitionForJob(db,job,logger),/forced-recognition-failure/);db.run=original;
  assert.deepEqual(db.all('SELECT * FROM agenda_items'),before);assert.deepEqual(db.all('SELECT * FROM decisions'),decisions);
  assert.equal(applyProtocolRecognitionForJob(db,job,logger).applied,true);assert.equal(applyProtocolRecognitionForJob(db,job,logger).applied,false);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM decisions').n,3);
}));

test('валидация форматов не меняет БД; пустой документ не блокирует следующий',()=>fixture(async({db,api,ingest})=>{
  const record=await ingest(sample,'valid.txt');const input={documentId:record.documentId,name:'Формат',requiredPhrase:'кафедры',aliases:{decision:['Заключили']}};
  assert.equal((await api('/api/protocol-imports/recognition',{...input,requiredPhrase:''},'PUT')).status,400);
  assert.equal((await api('/api/protocol-imports/recognition',{...input,aliases:{heard:['Решение']}},'PUT')).status,400);
  assert.equal((await api('/api/protocol-imports/recognition',{...input,documentId:'missing'},'PUT')).status,404);
  assert.equal((await api('/api/protocol-imports/recognition',{...input,requiredPhrase:'несовпадение'},'PUT')).status,400);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM document_templates').n,0);
  await ingest('','empty.txt');await ingest(sample.replace('№ 25','№ 27').replace('«00»','«07»'),'ready.txt');
  const list=(await api('/api/protocol-imports?year=2026')).body;assert.equal(list.summary.total,3);assert.equal(list.summary.ready,1);
}));

test('Подбор по вопросу возвращает его строки, не меняет протокол и не подтверждает соседние поля', () => fixture(async ({ db, workspace, api, ingest, tools }) => {
  const record = await ingest(sample.replaceAll('Решение:', 'Итоговое заключение:'));
  const { meetingId } = await tools(record);
  const view = () => getMeeting(db, workspace.id, meetingId);
  const before = view();
  const review = before.reviews.find(r => r.agendaHint?.agendaId === before.agenda[1].id);
  const hint = await api('/api/assistant/review-repair', { reviewItemId: review.id });
  assert.equal(hint.status, 200);
  assert.equal(hint.body.versionId, record.versionId);
  assert.equal(hint.body.field, 'decisionText');
  assert.equal(hint.body.extracted.kind, 'quote');
  assert.match(hint.body.extracted.value, /Индивидуальные планы работы преподавателей одобрить/);
  assert.doesNotMatch(hint.body.extracted.sourceQuote, /кафедры от|содержание лекций|статью/iu);
  const { lineStart, lineEnd } = hint.body.extracted.locator;
  assert.equal(hint.body.extracted.sourceQuote, sample.replaceAll('Решение:', 'Итоговое заключение:').split('\n').slice(lineStart - 1, lineEnd).join('\n'));
  const bulk = await api('/api/assistant/review-repair-apply-all', { items: [{ reviewId: review.id, appliedValue: hint.body.extracted.value }] });
  assert.equal(bulk.body.results[0].ok, false);
  assert.deepEqual(view(), before);
  const path = '/api/meetings/' + meetingId + '/agenda/' + before.agenda[1].id;
  const payload = { decisionText: hint.body.extracted.value, expectedUpdatedAt: before.agenda[1].updated_at };
  assert.equal((await api(path, payload, 'PATCH')).status, 200);
  assert.equal((await api(path, { ...payload, decisionText: 'Другой вариант' }, 'PATCH')).status, 409);
  assert.equal(view().agenda[1].decision_text, payload.decisionText);
  assert.equal(view().agenda[0].decision_text, null);
  assert.equal(view().reviews.some(r => r.id === review.id), false);
  assert.equal((await api('/api/assistant/review-repair', { reviewItemId: review.id })).status, 404);
}));

test('Название и решение исправляются независимо, дата заседания не заменяет пропущенный текст', () => fixture(async ({ db, workspace, api, ingest, tools }) => {
  const record = await ingest('ПРОТОКОЛ заседания кафедры № 65 от 05.07.2026\nНачало заседания 14:30\nПо первому вопросу слушали доклад о практике студентов.\nОбсудили: Петров предложил уточнить расписание и провести инструктаж.\nПо второму вопросу слушали доклад о подготовке отчёта.\nРешили: Подготовить сводный отчёт.');
  const { meetingId } = await tools(record);
  const view = () => getMeeting(db, workspace.id, meetingId);
  const [first, second] = view().agenda;
  const ask = async (item, field) => {
    const review = view().reviews.find(r => r.agendaHint?.field === field && r.agendaHint.agendaId === item.id);
    return (await api('/api/assistant/review-repair', { reviewItemId: review.id })).body.extracted;
  };
  const decision = await ask(first, 'decisionText');
  assert.equal(decision.kind, 'draft');
  assert.match(decision.value, /провести инструктаж/u);
  assert.doesNotMatch(decision.value, /14:30|отчёт/u);
  const title = await ask(second, 'title');
  assert.equal(title.value, 'О подготовке отчёта.');
  assert.equal(title.kind, 'draft');
  const before = second.decision;
  const edited = await api('/api/meetings/' + meetingId + '/agenda/' + second.id, { title: title.value }, 'PATCH');
  assert.equal(edited.status, 200);
  assert.deepEqual(view().agenda[1].decision, before);
  assert.equal(view().agenda[0].decision, null);
}));

test('Подбор ограничен фрагментом, отбрасывает дату, подмену цитаты и неподтверждённый срок', () => fixture(async ({ db, workspace, ingest, tools }) => {
  const { suggestAgendaHint } = await import('../packages/protocols/src/agenda-hints.mjs');
  const record = await ingest('ПРОТОКОЛ заседания кафедры № 66 от 05.07.2026\nНачало заседания 14:30\nПовестка дня:\n1. О летней практике\n2. О диссертациях\nПо первому вопросу слушали доклад об организации практики.\nОбсудили: Программа практики нуждается в уточнении.\nПо второму вопросу слушали доклад аспиранта.\nРешили: Принять диссертацию.');
  const { meetingId } = await tools(record);
  const { reviews } = getMeeting(db, workspace.id, meetingId);
  const review = reviews.find(r => r.agendaHint?.field === 'decisionText');
  const quote = 'Программа практики нуждается в уточнении.';
  let request;
  const ask = async (value, sourceQuote = quote) => suggestAgendaHint(db, workspace.id, review, {
    enabled: true, process: async input => {
      request = input;
      return { status: 'completed', result: { field: 'decisionText', value, sourceQuote } };
    }
  });
  const draft = await ask('Доработать программу практики.');
  assert.doesNotMatch(request.text, /14:30|диссертац|аспиранта|05.07/u);
  assert.match(request.query, /решения/u);
  assert.equal(draft.extracted.kind, 'draft');
  assert.equal(draft.extracted.method, 'model');
  assert.equal(draft.extracted.sourceQuote, quote);
  assert.equal((await ask('14:30')).extracted, null);
  assert.equal((await ask('05.07.2026')).extracted, null);
  assert.equal((await ask('Принять диссертацию.', 'Принять диссертацию.')).extracted, null);
  assert.equal((await ask('Доработать программу практики до 01.08.2026.')).extracted, null);
  assert.equal((await ask('Подготовить отчёт о диссертациях.')).extracted, null);
  db.run("UPDATE documents SET lifecycle_status = 'archived' WHERE id = ?", record.documentId);
  assert.equal(await ask('Доработать программу практики.'), null);
}));

test('Ненумерованный вопрос берётся из повестки. Время без темы не даёт подсказки', () => fixture(async ({ api, ingest, tools }) => {
  for (const [number, agenda, expected] of [['67','— Об итогах практики','Об итогах практики'], ['68','Начало заседания в 14:30',null]]) {
    const record = await ingest('ПРОТОКОЛ заседания кафедры № ' + number + ' от 05.07.2026\nВремя 14:30\nПовестка дня:\n' + agenda, number + '.txt');
    const { meetingId } = await tools(record);
    const { items } = (await api('/api/review?status=open')).body;
    const target = items.find(r => r.agendaHint?.meetingId === meetingId && !r.agendaHint.agendaId);
    const result = await api('/api/assistant/review-repair', { reviewItemId: target.id });
    assert.equal(result.status, 200);
    assert.equal(result.body.extracted?.value ?? null, expected);
  }
}));

test('Отклонённое предложение не подставляется. Перенос сохраняет маршрут к вопросу, удаление убирает подсказку', () => fixture(async ({ db, workspace, api, ingest, tools }) => {
  const record = await ingest('ПРОТОКОЛ заседания кафедры № 72 от 05.07.2026\nПовестка дня:\n1. Об учебном плане\nСлушали: Доклад об учебном плане.\nОбсудили: Сидоров предложил утвердить план.\nПредложение отклонено.');
  const { meetingId } = await tools(record);
  const [item] = getMeeting(db, workspace.id, meetingId).agenda;
  const target = createMeeting(db, workspace.id, { protocolNumber: '73', meetingDate: '2026-07-06' });
  const find = async () => (await api('/api/review?status=open')).body.items.find(r => r.source_id === record.versionId);
  const review = await find();
  const hint = async () => (await api('/api/assistant/review-repair', { reviewItemId: review.id })).body;
  assert.equal((await hint()).extracted, null);
  transferAgendaItem(db, workspace.id, meetingId, item.id, { requestId: 'move-395', targetMeetingId: target.id });
  assert.equal((await find()).agendaHint.meetingId, target.id);
  assert.equal((await hint()).meetingId, target.id);
  deleteAgendaItem(db, workspace.id, target.id, item.id);
  assert.ok(!(await find())?.agendaHint);
}));

test('Дата приказа не создаёт напоминание, ручной срок сохраняется после повтора', () => fixture(async ({ db, workspace, ingest, tools, reprocess }) => {
  const record = await ingest('ПРОТОКОЛ заседания кафедры № 74 от 05.07.2026\nПовестка дня:\n1. О плане\nСлушали: Доклад.\nРешили: Исполнить приказ от 01.07.2026.');
  const { meetingId } = await tools(record);
  const question = () => getMeeting(db, workspace.id, meetingId).agenda[0];
  const { id, decision } = question();
  const calendar = () => db.all("SELECT starts_at FROM calendar_items WHERE source_kind='decision' AND source_id=?", decision.id);
  assert.equal(decision.due_date, null);
  assert.deepEqual(calendar(), []);
  updateAgendaItem(db, workspace.id, meetingId, id, { dueDate: '2026-09-01' });
  await reprocess(record);
  assert.equal(question().decision.due_date, '2026-09-01');
  assert.deepEqual(calendar().map(row => row.starts_at), ['2026-09-01']);
}));

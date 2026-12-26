import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { newId } from '../../core/src/ids.mjs';
import { assertObjectAccess, resolveObjectAccess } from '../../access-control/src/service.mjs';
import { directivePoints } from './points.mjs';

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function requireCirculation(condition, message, status = 400) {
  if (!condition) throw new AppError('circulation_invalid', message, status);
}

export function decodeFile(value, limit) {
  requireCirculation(typeof value === 'string' && value && /^[A-Za-z0-9+/]+={0,2}$/u.test(value), 'Выберите файл.');
  const file = Buffer.from(value, 'base64');
  requireCirculation(file.length > 8 && file.length <= limit * 1024 * 1024, 'Проверьте размер файла.');
  return file;
}

function pngSize(bytes) {
  return bytes.length >= 33 && bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a'
    && bytes.toString('ascii',12,16) === 'IHDR' && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
    && bytes.readUInt32BE(16) <= 4096 && bytes.readUInt32BE(20) <= 4096
    && bytes.subarray(-8).toString('hex') === '49454e44ae426082';
}

function roster(db, ws, at) {
  const people = new Map();
  const rows = db.all("SELECT p.id,p.display_name AS name, COALESCE(pos.name,p.position,'') AS position, COALESCE(u.name,'') AS unit FROM people p LEFT JOIN person_appointments a ON a.person_id=p.id AND a.workspace_id=p.workspace_id AND a.valid_from<=? AND (a.valid_to IS NULL OR a.valid_to>=?) LEFT JOIN organizational_units u ON u.id=a.unit_id AND u.workspace_id=p.workspace_id LEFT JOIN organization_positions pos ON pos.id=a.position_id AND pos.workspace_id=p.workspace_id WHERE p.workspace_id=? AND p.status='active' AND (a.id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM person_appointments hist WHERE hist.person_id=p.id AND hist.workspace_id=p.workspace_id)) ORDER BY p.display_name,p.id,a.appointment_kind='primary' DESC,a.valid_from DESC", at, at, ws);
  for (const row of rows) {
    if (!people.has(row.id)) people.set(row.id, { ...row });
    else for (const field of ['unit','position']) {
      const person = people.get(row.id);
      if (row[field] && !person[field].split(', ').includes(row[field])) person[field] = [person[field], row[field]].filter(Boolean).join(', ');
    }
  }
  return [...people.values()];
}

function card(db, sheet) {
  if (!sheet) return null;
  const rows = db.all("SELECT p.person_id AS id,p.full_name AS name,p.position,p.unit,r.confirmed_at AS confirmed,r.sample_id,r.scan_id FROM circulation_rows p LEFT JOIN circulation_receipts r USING(sheet_id,person_id) WHERE p.sheet_id=? ORDER BY p.rowid", sheet.id)
    .map(({ confirmed, sample_id, scan_id, ...row }) => ({ ...row, date: confirmed?.slice(0,10) || null,
      paper: Boolean(scan_id), proof: sample_id || scan_id || null }));
  return { id: sheet.id, date: sheet.created_at.slice(0,10), heading: sheet.heading, content: sheet.content,
    due: sheet.due, rows, done: rows.filter(r => r.date).length,
    scans: db.all('SELECT id FROM circulation_scans WHERE sheet_id=? ORDER BY rowid', sheet.id).map(r => r.id) };
}

function eligible(db, ws, personId, source) {
  const account = db.get('SELECT id,role FROM auth_accounts WHERE workspace_id=? AND person_id=? AND is_active=1',ws,personId);
  if (!account) return false;
  const user = { enabled:true, authenticated:true, accountId:account.id, role:account.role, personId };
  return resolveObjectAccess(db,ws,user,'directive',source.id).allowed &&
    resolveObjectAccess(db,ws,user,'document',source.document_id).allowed;
}

export function circulationContext(db, ws, auth, id, config) {
  const source = db.get("SELECT d.*, v.document_id, v.blob_sha256, doc.lifecycle_status, doc.current_version_id FROM directives d JOIN document_versions v ON v.id=d.source_document_version_id JOIN documents doc ON doc.id=v.document_id AND doc.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.id=?", ws, id);
  requireCirculation(source, 'Распоряжение не найдено.', 404);
  const grant = assertObjectAccess(db,ws,auth,'directive',id);
  assertObjectAccess(db,ws,auth,'document',source.document_id);
  requireCirculation(source.status === 'active' && source.lifecycle_status === 'active'
    && source.current_version_id === source.source_document_version_id, 'Откройте действующую редакцию распоряжения.',409);
  const personal = Boolean(auth.enabled && config.authMode === 'accounts' && auth.accountId && auth.personId);
  const manage = grant.role === 'admin' || (['owner','controller'].includes(grant.role) &&
    ['policy_owner','explicit_grant'].includes(grant.reason));
  const points = directivePoints(db,ws,id).filter(p => !['not_ours','unimportant'].includes(p.directive_relevance)
    && p.status !== 'cancelled' && /(?:^|[^\p{L}])(?:довести|ознакомить|обеспечить\s+ознакомление)(?!\p{L})/iu.test(p.instruction_text)
    && !/не\s+(?:довести|доводить|ознакомить|знакомить)|ознакомлени[ея]\s+не\s+требу/iu.test(p.instruction_text));
  const kind = {order:'Приказ',directive:'Распоряжение',decree:'Указ'}[source.directive_kind] || source.directive_kind;
  const heading = [kind, source.document_number, source.issued_at?.split('-').reverse().join('.'), source.title].filter(Boolean).join(' · ');
  const evidence = { versionId: source.source_document_version_id, sha256: source.blob_sha256,
    points: points.map(p => ({ id:p.id, number:p.source_item_no, text:p.instruction_text, due:p.due_date, evidence:p.evidence_json })) };
  const revision = digest(JSON.stringify([heading,source.summary,evidence]));
  const latest = db.get('SELECT * FROM circulation_sheets WHERE workspace_id=? AND directive_id=? ORDER BY rowid DESC LIMIT 1',ws,id);
  const current = latest?.revision === revision ? latest : null;
  const sheet = card(db,current);
  const sample = personal ? db.get('SELECT sample_id FROM circulation_samples WHERE workspace_id=? AND account_id=? AND person_id=?',ws,auth.accountId,auth.personId) : null;
  const mine = personal && sheet?.rows.find(r => r.id === auth.personId);
  const template = manage && db.get('SELECT document_xml FROM circulation_templates WHERE directive_id=?',id)?.document_xml;
  const result = { manage, personal, revision, heading, hasSample:Boolean(sample), sampleId:sample?.sample_id || null, sheet:null };
  if (manage) {
    const people = roster(db,ws,source.issued_at || new Date().toISOString().slice(0,10));
    const text = points.map(p => (p.source_item_no ? 'П. ' + p.source_item_no + '. ' : '') + p.instruction_text).join('\n');
    const all = points.length === 1 && /(?:всех\s+сотрудников\s+кафедры|личного\s+состава\s+кафедры|всему\s+составу\s+кафедры)/iu.test(text)
      && !/кроме|исключ|за\s+вычетом|только/iu.test(text);
    const excluded = /кроме|исключ|за\s+вычетом|только/iu.test(text);
    const normalize = name => name.toLowerCase().replaceAll('ё','е').replace(/[^\p{L}\d]+/gu,' ').trim();
    const phrase = ' ' + normalize(text) + ' ';
    const exact = points.length === 1 && !excluded ? people.filter(person => {
      const full = normalize(person.name);
      return full.split(' ').length >= 3 && phrase.includes(' ' + full + ' ') &&
        people.filter(p => normalize(p.name) === full).length === 1;
    }).map(person => person.id) : [];
    const dates = new Set(points.map(p => p.due_date).filter(Boolean));
    const history = db.all('SELECT id,created_at FROM circulation_sheets WHERE workspace_id=? AND directive_id=? AND id<>? ORDER BY rowid DESC',ws,id,sheet?.id || '').map(r => ({
      id:r.id, date:r.created_at.slice(0,10),
      ...db.get('SELECT count(*) AS total,count(confirmed_at) AS done FROM circulation_rows LEFT JOIN circulation_receipts USING(sheet_id,person_id) WHERE sheet_id=?',r.id),
      scans:db.all('SELECT id FROM circulation_scans WHERE sheet_id=?',r.id).map(s => s.id)
    }));
    if (sheet) for (const row of sheet.rows) row.access = auth.enabled && config.authMode === 'accounts' && eligible(db,ws,row.id,source);
    Object.assign(result,{ people, history, custom:Boolean(template), detected:Boolean(points.length), stale:Boolean(latest && !current),
      suggested:sheet ? sheet.rows.map(r => r.id) : all ? people.map(p => p.id) : exact,
      multiple:points.length > 1, conflictingDates:dates.size > 1,
      content:sheet?.content ?? (text || source.summary || source.title),
      due:sheet ? sheet.due : dates.size === 1 ? [...dates][0] : null });
  }
  if (sheet && (manage || mine)) {
    result.sheet = manage ? sheet : { id:sheet.id,content:sheet.content,due:sheet.due };
    if (mine) result.sheet.mine = { date:mine.date };
  }
  return { result, heading, evidence, template, source, ws, auth, id, actor:auth.accountId || 'local', current };
}

export function applyCirculation(db, ctx, action, body, template) {
  const { result:d, current, ws, id, auth, actor, source, heading, evidence } = ctx;
  const now = new Date().toISOString();
  const check = requireCirculation;
  const owner = [ws,auth.accountId,auth.personId];
  check(body && typeof body === 'object','Нет данных.');
  const personal = action === 'sign' || action === 'revoke';
  check(personal ? d.personal : d.manage,'Эта операция недоступна.',403);
  if (action === 'revoke') {
    check(d.sampleId && d.sampleId === body.sampleId,'Образец уже изменился.',409);
    db.run('DELETE FROM circulation_samples WHERE workspace_id=? AND account_id=? AND person_id=?',...owner);
    return;
  }
  check(body.revision === d.revision,'Содержание изменилось. Откройте распоряжение заново.',409);
  if (action === 'template') {
    if (!template) db.run('DELETE FROM circulation_templates WHERE directive_id=?',id);
    else db.run('INSERT INTO circulation_templates VALUES (?,?,?,?) ON CONFLICT(directive_id) DO UPDATE SET document_xml=excluded.document_xml,actor=excluded.actor,updated_at=excluded.updated_at',id,template,actor,now);
    return;
  }
  const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
  if (action === 'save') {
    const rows = d.people.filter(p => ids.has(p.id));
    check(rows.length && rows.length === ids.size,'Проверьте состав сотрудников.');
    const content = typeof body.content === 'string' && body.content.trim();
    const due = body.due || null;
    check(!d.conflictingDates || due || current,'В пунктах разные сроки. Укажите срок ознакомления.');
    check(content && content.length <= 12000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content),'Проверьте текст листа.');
    check(!due || (typeof due === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(due) && Number.isFinite(Date.parse(due)) && new Date(due).toISOString().startsWith(due)),'Проверьте дату.');
    const same = current && current.content === content && current.due === due;
    if (same && d.sheet.rows.length === rows.length && d.sheet.rows.every(r=>ids.has(r.id))) return;
    check((body.sheetId || null) === (current?.id || null),'Состав изменился. Обновите карточку.',409);
    const sid = newId('sheet');
    db.run('INSERT INTO circulation_sheets VALUES (?,?,?,?,?,?,?,?,?,?,?)',sid,ws,id,source.source_document_version_id,
      d.revision,heading,content,due,JSON.stringify(evidence),actor,now);
    for (const row of rows) {
      db.run('INSERT INTO circulation_rows VALUES (?,?,?,?,?)',sid,row.id,row.name,row.position,row.unit);
      if (same) db.run('INSERT INTO circulation_receipts SELECT ?,person_id,account_id,sample_id,image,scan_id,confirmed_at FROM circulation_receipts WHERE sheet_id=? AND person_id=?',sid,current.id,row.id);
    }
    return;
  }
  check(current && current.id === body.sheetId,'Откройте актуальный лист.',409);
  if (action === 'sign') {
    check(d.sheet?.mine,'Вас нет в списке ознакомления.',403);
    if (d.sheet.mine.date) return;
    check((body.sampleId || null) === d.sampleId,'Образец обновлён. Проверьте его перед подтверждением.',409);
    if (body.sample) {
      const bytes = decodeFile(body.sample,1);
      check(pngSize(bytes),'Для подписи нужен файл PNG размером до 4096 × 4096.');
      db.run('INSERT INTO circulation_samples VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,account_id,person_id) DO UPDATE SET sample_id=excluded.sample_id,image=excluded.image',...owner,newId('sample'),bytes);
    }
    const sample = db.get('SELECT * FROM circulation_samples WHERE workspace_id=? AND account_id=? AND person_id=?',...owner);
    check(sample,'Выберите свой образец подписи.');
    db.run('INSERT INTO circulation_receipts VALUES (?,?,?,?,?,NULL,?)',current.id,auth.personId,auth.accountId,sample.sample_id,sample.image,now);
    return;
  }
  check(action === 'paper' && ids.size && [...ids].every(key => d.sheet.rows.some(r => r.id===key)),'Выберите строки листа.');
  const bytes = decodeFile(body.scan,8);
  const format = pngSize(bytes) ? 'png' : bytes.subarray(0,3).toString('hex') === 'ffd8ff' ? 'jpg' :
    bytes.subarray(0,5).toString() === '%PDF-' ? 'pdf' : '';
  check(format,'Выберите PDF, JPEG или PNG.');
  const hash = digest(bytes);
  const prior = db.get('SELECT id FROM circulation_scans WHERE sheet_id=? AND digest=?',current.id,hash);
  const scan = prior?.id || newId('scan');
  check([...ids].every(key => { const r=d.sheet.rows.find(row=>row.id===key);return !r.date || r.proof===scan; }),
    'Часть сотрудников уже подтвердила ознакомление. Обновите лист.',409);
  if (!prior) db.run('INSERT INTO circulation_scans VALUES (?,?,?,?,?,?,?)',scan,current.id,bytes,format,hash,actor,now);
  for (const key of ids) db.run('INSERT INTO circulation_receipts VALUES (?,?,?,NULL,NULL,?,?) ON CONFLICT(sheet_id,person_id) DO NOTHING',
    current.id,key,auth.accountId || null,scan,now);
}

export function exportSheet(db, ctx, sid) {
  requireCirculation(ctx.result.manage,'Нет доступа к выпуску листа.',403);
  const sheet = card(db,db.get('SELECT * FROM circulation_sheets WHERE workspace_id=? AND directive_id=? AND id=?',ctx.ws,ctx.id,sid));
  requireCirculation(sheet,'Лист не найден.',404);
  return sheet;
}

// A reminder is computed only for a personal session, after both access checks.
// Opening a card or downloading a file never counts as acknowledgement.
export function markPendingSheets(db, ws, auth, config, items) {
  if (!(auth.enabled && auth.personId && auth.accountId && config.authMode === 'accounts')) return;
  const pending = new Set(db.all(
    "SELECT s.directive_id FROM circulation_sheets s JOIN circulation_rows p ON p.sheet_id=s.id LEFT JOIN circulation_receipts r USING(sheet_id,person_id) WHERE s.workspace_id=? AND p.person_id=? AND r.sheet_id IS NULL AND NOT EXISTS(SELECT 1 FROM circulation_sheets newer WHERE newer.workspace_id=s.workspace_id AND newer.directive_id=s.directive_id AND newer.rowid>s.rowid)",
    ws,auth.personId).map(row => row.directive_id));
  for (const item of items) {
    if (!pending.has(item.id)) continue;
    try {
      const {result} = circulationContext(db,ws,auth,item.id,config);
      if (result.sheet?.mine && !result.sheet.mine.date) item.acknowledgementPending = true;
    } catch (error) {
      if (![403,404,409].includes(error.statusCode ?? error.status)) throw error;
    }
  }
}

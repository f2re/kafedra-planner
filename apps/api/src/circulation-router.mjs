import { auditAction, resolveAuthContext } from '../../../packages/auth/src/service.mjs';
import { readJson, sendJson } from './http-utils.mjs';
import {
  applyCirculation, circulationContext, decodeFile, digest, exportSheet, requireCirculation as check
} from '../../../packages/directive-archive/src/circulation.mjs';
import { importTemplate, renderSheet } from '../../../packages/directive-archive/src/circulation-docx.mjs';

const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
function download(res, bytes, format) {
  res.writeHead(200, {
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-type': { docx, pdf:'application/pdf', jpg:'image/jpeg', png:'image/png' }[format],
    'content-disposition': 'attachment; filename="circulation.' + format + '"',
    'content-length': bytes.length
  });
  res.end(Buffer.from(bytes));
}

export async function routeCirculation(db, ws, config, req, res, id, path) {
  function record(action, sheetId) {
    auditAction(db,{ workspaceId:ws, accountId:req.auth.accountId, personId:req.auth.personId,
      action:'circulation.' + action,targetKind:'directive',targetId:id,details:{sheetId:sheetId || null} });
  }
  function context() {
    const auth = resolveAuthContext(db,req,config);
    check(auth.authenticated && auth.accountId === req.auth.accountId && auth.personId === req.auth.personId &&
      (!auth.enabled || auth.workspaceId === ws) && !auth.mustChangePassword,'Войдите заново.',403);
    return circulationContext(db,ws,auth,id,config);
  }
  function present(state) {
    const {result} = state;
    if (result.sheet?.rows) result.sheet.rows = result.sheet.rows.map(({proof,...row}) => row);
    return sendJson(res,200,result);
  }
  const ctx = context();
  const [sid, format, scanId] = path;
  if (req.method === 'POST') {
    const action = sid || 'save';
    check(path.length <= 1 && ['save','sign','revoke','template','paper'].includes(action),'Нет такого действия.',404);
    check(['sign','revoke'].includes(action) ? ctx.result.personal : ctx.result.manage,'Нет доступа.',403);
    const body = await readJson(req, (action === 'paper' ? 12 : 3) * 1024 * 1024);
    const template = action === 'template' && body?.docx !== null ?
      await importTemplate(config.tempDir,decodeFile(body?.docx,2)) : null;
    db.transaction(() => {
      const state = context();
      const before = db.get('SELECT total_changes() AS n').n;
      applyCirculation(db,state,action,body,template);
      if (db.get('SELECT total_changes() AS n').n !== before) record(action,action === 'save' ? context().current.id : state.current?.id);
    });
    return present(context());
  }
  check(req.method === 'GET','Метод недоступен.',405);
  if (!path.length) return present(ctx);
  check(ctx.result.manage,'Нет доступа.',403);
  if (sid === 'example' && path.length === 1) return download(res,await renderSheet(config.tempDir),'docx');
  const sheet = exportSheet(db,ctx,sid);
  if (format === 'scans' && path.length === 3) {
    const scan = db.get('SELECT content,format FROM circulation_scans WHERE sheet_id=? AND id=?',sid,scanId);
    check(scan,'Скан не найден.',404);
    record('scan_download',sid);
    return download(res,scan.content,scan.format);
  }
  check(path.length === 2 && ['blank','pdf'].includes(format),'Неизвестный формат.',404);
  const pdf = format === 'pdf';
  // Never expose signed images in an editable archive or place them in uploaded XML.
  const key = (state, data) => digest(JSON.stringify(pdf ? data : [data.id,state.template]));
  const snapshot = key(ctx,sheet);
  const cached = () => db.get('SELECT content FROM circulation_exports WHERE sheet_id=? AND snapshot=? AND format=?',sid,snapshot,format);
  let bytes = cached()?.content;
  if (!bytes) {
    const samples = pdf ? new Map(db.all('SELECT person_id,image FROM circulation_receipts WHERE sheet_id=? AND image IS NOT NULL',sid)
      .map(row => [row.person_id,Buffer.from(row.image)])) : null;
    const output = await renderSheet(config.tempDir,sheet,samples,pdf ? null : ctx.template);
    db.transaction(() => {
      const latest = context();
      check(key(latest,exportSheet(db,latest,sid)) === snapshot,'Состав или отметки изменились. Обновите лист.',409);
      db.run('INSERT OR IGNORE INTO circulation_exports VALUES (?,?,?,?,?,?,?)',
        sid,snapshot,format,digest(output),output,ctx.actor,new Date().toISOString());
    });
    bytes = cached().content;
  }
  record(format + '_download',sid);
  return download(res,bytes,pdf ? 'pdf' : 'docx');
}

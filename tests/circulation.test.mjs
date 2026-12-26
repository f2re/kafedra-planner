import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { processDocumentJob } from '../apps/worker/src/processor.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';

const original = [
  'РАСПОРЯЖЕНИЕ', 'от 8 августа 2026 года № 47-р', 'РАСПОРЯЖАЮСЬ:',
  '1. Ознакомить всех сотрудников кафедры до 20 августа 2026 года.',
  '2. Проверить документы.'
].join('\n');

async function setup(t, auth = false) {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-directive-intake-'));
  const config = loadConfig({
    KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: String(auth), KAFEDRA_AUTH_MODE: 'accounts',
    KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_PREVIEW_ENABLED: 'false'
  });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  const ws = ensureDefaultWorkspace(db).id;
  const logger = { info() {}, error() {} };
  const app = createApp({ database: db, config, logger });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((done) => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  async function upload(extra = {}, body = original, path = '/api/directive-archive') {
    const response = await fetch(base + path, {
      method: 'POST', body,
      headers: {
        'content-type': 'text/plain', 'x-file-name': '47.txt',
        'x-directive-number': encodeURIComponent('№ 47 – Р'), 'x-directive-date': '2026-08-08',
        'x-directive-title': encodeURIComponent('Оригинальное название'), 'x-directive-issuer': encodeURIComponent('Кафедра А'),
        ...extra
      }
    });
    return { status: response.status, body: await response.json() };
  }

  async function processJob(jobId) {
    const job = db.get('SELECT payload_json FROM jobs WHERE id = ?', jobId);
    await processDocumentJob(db, JSON.parse(job.payload_json), logger, config);
  }
  return { root, db, ws, base, upload, processJob };
}

import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { readZipEntry, writeZipArchive } from '../packages/plan-docx/src/archive.mjs';

test('Доведение по пункту, состав, бланк и выпуск по версии распоряжения',async t => {
  const {root,db,ws,base,upload,processJob} = await setup(t);
  const {item,document} = (await upload()).body;
  await processJob(document.jobId);
  const people = ['Петров Иван Иванович','Петров Илья Иванович'].map(displayName =>
    createPerson(db,ws,{displayName,position:'Старший преподаватель'}).id);
  const url = base + '/api/directive-archive/' + item.id + '/circulation';
  const post = async (path, data, status=200) => {
    const response = await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    const json = await response.json();
    assert.equal(response.status,status,JSON.stringify(json));
    return json;
  };
  const state = await (await fetch(url)).json();
  assert.equal(state.detected,true,JSON.stringify(state));
  assert.equal(state.personal,false);
  assert.deepEqual(state.suggested.sort(),people.sort());
  assert.equal(state.due,'2026-08-20');
  const {revision,content,due} = state;
  const create = {revision,content:content+' & {{DUE}} <проверка>',due,ids:people};
  const {sheet} = await post('',create);
  const one = {revision,sheetId:sheet.id};
  await post('/sign',one,403);
  assert.equal((await post('',{...create,ids:[...people,people[0]]})).sheet.id,sheet.id);
  assert.equal(JSON.parse(db.get('SELECT evidence_json FROM circulation_sheets').evidence_json).points.length,1);
  const example = Buffer.from(await (await fetch(url+'/example')).arrayBuffer());
  const local = join(root,'example.docx');
  await writeFile(local,example);
  const xml = (await readZipEntry(local,'word/document.xml')).toString();
  const injected = join(root,'external.docx');
  await writeZipArchive(injected,{'word/document.xml':xml.replace('<w:body>','<w:body><w:instrText>INCLUDETEXT</w:instrText>')});
  await post('/template',{revision,docx:(await readFile(injected)).toString('base64')},400);
  assert.equal((await post('/template',{revision,docx:example.toString('base64')})).custom,true);
  const read = async format => {
    const response = await fetch(url+'/'+sheet.id+'/'+format);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status,200,bytes.subarray(0,200).toString());
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    return bytes;
  };
  const blank = await read('blank');
  assert.deepEqual(await read('blank'),blank);
  assert.equal(db.get('SELECT count(*) n FROM circulation_exports').n,1);
  await writeFile(local,blank);
  const filled = (await readZipEntry(local,'word/document.xml')).toString();
  assert.match(filled,/Петров Илья Иванович/u);
  assert.match(filled,/&amp; \{\{DUE\}\} &lt;проверка&gt;/u);
  assert.equal(filled.includes('{{SIGN}}'),false);
  if (spawnSync('soffice',['--version']).status===0) {
    const pdf = await read('pdf');
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    assert.deepEqual(await read('pdf'),pdf);
  }
  db.run("UPDATE directives SET title='Правка' WHERE id=?",item.id);
  await post('',create,409);
  const changed = await (await fetch(url)).json();
  assert.equal(changed.stale,true);
  assert.equal(changed.sheet,null);
  assert.equal(changed.history[0].id,sheet.id);
  assert.equal(db.get("SELECT count(*) n FROM assignments WHERE status='completed'").n,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { Database } from '../packages/storage/src/database.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { registerDocument } from '../packages/storage/src/documents.mjs';
import { createPerson } from '../packages/work-management/src/service.mjs';
import { createAuthAccount } from '../packages/auth/src/service.mjs';
import { setObjectAccess } from '../packages/access-control/src/service.mjs';
import { createDirectiveArchiveEntry } from '../packages/directive-archive/src/service.mjs';

// A single pixel, never a real signature.
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('Личное ознакомление привязано к сессии и редакции, отзыв не меняет историю, сканы закрыты', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kafedra-circulation-auth-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'true', KAFEDRA_AUTH_MODE: 'accounts' });
  const db = new Database(config.databasePath, { migrationsDir: resolve('migrations') });
  const workspaceId = ensureDefaultWorkspace(db).id;
  const app = createApp({ database: db, config, logger: { info() {}, error() {} } });
  t.after(async () => {
    app.closeAllConnections();
    await new Promise(done => app.close(done));
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const base = `http://127.0.0.1:${app.address().port}`;
  const json = { 'content-type': 'application/json' };
  async function login(username) {
    const password = 'CirculationTest2026';
    const { id } = createPerson(db, workspaceId, { displayName: username });
    const account = createAuthAccount(db, workspaceId, { username, password, personId: id, role: 'staff' });
    const response = await fetch(base + '/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify({ username, password }) });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    return { id, accountId: account.id, headers: { cookie, 'x-csrf-token': (await response.json()).csrfToken } };
  }
  const owner = await login('sheet-owner');
  const first = await login('sheet-first');
  const second = await login('sheet-second');
  const { documentId, versionId } = registerDocument(db, {
    workspaceId, title: 'Распоряжение', originalName: 'order.pdf', mediaType: 'application/pdf', detectedFormat: 'pdf',
    blob: { sha256: 'c'.repeat(64), sizeBytes: 100, storagePath: join(root, 'order.pdf') }
  });
  const order = createDirectiveArchiveEntry(db, {
    workspaceId, documentVersionId: versionId, documentNumber: '4-р', issuedAt: '2026-11-10',
    title: 'О регламенте', directiveKind: 'Распоряжение', direction: 'organizational'
  });
  function allow(kind, people) {
    setObjectAccess(db, workspaceId, kind, kind === 'document' ? documentId : order.id, {
      ownerPersonId: owner.id, grants: people.map(person => ({ personId: person.id, role: 'reader' }))
    });
  }
  const url = `${base}/api/directive-archive/${order.id}/circulation`;
  async function request(user, path = '', body, expected = 200) {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET', headers: { ...json, ...user?.headers }, body: body ? JSON.stringify(body) : undefined
    });
    const result = await response.json();
    assert.equal(response.status, expected, `${path} · ${JSON.stringify(result)}`);
    assert.equal(JSON.stringify(result).includes(pixel), false);
    return result;
  }

  allow('directive', [first, second]);
  allow('document', [first]);
  await request(null, '', null, 401);
  await request(second, '', null, 403);
  const { revision, manage } = await request(owner);
  assert.equal(manage, true);
  const create = { revision, ids: [first.id, second.id], content: 'Ознакомиться с регламентом.' };
  const { sheet } = await request(owner, '', create);
  assert.equal(sheet.done, 0);
  assert.equal((await request(owner, '', create)).sheet.id, sheet.id);
  const current = { sheetId: sheet.id, revision };
  await request(second, '/sign', { ...current, sample: pixel }, 403);
  allow('document', [first, second]);
  allow('directive', [first]);
  await request(second, '', null, 403);
  allow('directive', [first, second]);

  const pending = async user => {
    const response = await fetch(base + '/api/directive-archive', { headers:user.headers });
    assert.equal(response.status,200);
    return Boolean((await response.json()).items.find(item => item.id === order.id)?.acknowledgementPending);
  };
  assert.equal(await pending(first),true);
  assert.equal(await pending(owner),false);
  const read = await request(first);
  assert.equal(read.manage, false);
  assert.equal(read.personal, true);
  assert.equal(read.sheet.mine.date, null);
  assert.equal(read.sheet.rows, undefined);
  assert.equal(read.people, undefined);
  assert.equal(read.history, undefined);
  assert.equal(JSON.stringify(read).includes(second.id), false);
  await request(first, '', create, 403);
  await request(first, '/paper', { ...current, scan: pixel, ids: [second.id] }, 403);
  for (const format of ['blank', 'pdf']) await request(first, `/${sheet.id}/${format}`, null, 403);
  await request(owner, '/sign', { ...current, personId: first.id, sample: pixel }, 403);
  await request({ headers: { cookie: first.headers.cookie } }, '/sign', { ...current, sample: pixel }, 403);
  await request(first, '/sign', { ...current, sample: 'broken' }, 400);
  await request(first, '/sign', { ...current, revision: 'stale', sample: pixel }, 409);
  assert.equal(db.get('SELECT count(*) n FROM circulation_samples').n, 0);

  const sign = { ...current, sample: pixel, personId: second.id, accountId: second.accountId };
  const signed = await request(first, '/sign', sign);
  assert.ok(signed.sheet.mine.date);
  assert.ok(signed.sampleId);
  assert.equal(await pending(first),false);
  assert.equal(await pending(second),true);
  assert.equal(JSON.stringify(await request(owner)).includes(signed.sampleId),false);
  const receipt = db.get('SELECT * FROM circulation_receipts');
  assert.equal(receipt.person_id, first.id);
  assert.equal(receipt.account_id, first.accountId);
  assert.equal(receipt.sample_id, signed.sampleId);
  assert.equal(Buffer.from(receipt.image).toString('base64'), pixel);
  assert.equal((await request(first, '/sign', sign)).sampleId, signed.sampleId);
  assert.equal(db.get('SELECT count(*) n FROM circulation_receipts').n, 1);
  const other = await request(second);
  assert.equal(other.hasSample, false);
  assert.equal(other.sheet.mine.date, null);
  assert.equal(JSON.stringify(other).includes(signed.sampleId), false);
  await request(second, '/sign', { ...current, sampleId: signed.sampleId }, 409);
  await request(second, '/revoke', { sampleId: signed.sampleId }, 409);

  const paper = { ...current, ids: [second.id], scan: pixel };
  await request(owner, '/paper', { ...paper, ids: [second.id, first.id] }, 409);
  assert.equal(db.get('SELECT count(*) n FROM circulation_scans').n, 0);
  const uploaded = await request(owner, '/paper', paper);
  assert.equal(uploaded.sheet.done, 2);
  assert.deepEqual((await request(owner, '/paper', paper)).sheet.scans, uploaded.sheet.scans);
  const scan = `/${sheet.id}/scans/${uploaded.sheet.scans[0]}`;
  await request(second, scan, null, 403);
  const download = await fetch(url + scan, { headers: owner.headers });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('cache-control'), /no-store/u);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString('base64'), pixel);

  const changed = await request(owner, '', { ...create, ...current, content: 'Ознакомиться с новой редакцией.' });
  assert.notEqual(changed.sheet.id, sheet.id);
  assert.equal(changed.sheet.done, 0);
  assert.equal(changed.history[0].done, 2);
  await request(first, '/sign', sign, 409);
  const next = { sheetId: changed.sheet.id, revision, sampleId: signed.sampleId };
  assert.equal((await request(first)).sheet.mine.date, null);
  assert.equal((await request(first, '/revoke', { sampleId: signed.sampleId })).hasSample, false);
  await request(first, '/sign', next, 409);
  assert.equal(db.get('SELECT count(*) n FROM circulation_samples').n, 0);
  assert.deepEqual(db.get('SELECT * FROM circulation_receipts WHERE sheet_id=? AND person_id=?', sheet.id, first.id), receipt);
  assert.equal(db.get('SELECT count(*) n FROM circulation_receipts WHERE sheet_id=?', changed.sheet.id).n, 0);
});

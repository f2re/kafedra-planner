import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/api/src/app.mjs';
import { loadConfig } from '../packages/config/src/index.mjs';
import { storeIncomingStream } from '../packages/document-intake/src/blob-store.mjs';
import { ensureDefaultWorkspace } from '../packages/storage/src/bootstrap.mjs';
import { Database } from '../packages/storage/src/database.mjs';

// Stream 100 different uncompressed 1 MiB grayscale rasters. Keep the test
// independent of native OCR tools and never allocate the entire file in RAM.
async function* scan(hash) {
  let offset = 0;
  const offsets = [0];
  function write(data) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    hash.update(chunk);
    offset += chunk.length;
    return chunk;
  }
  function object(body) {
    offsets.push(offset);
    return write(`${offsets.length - 1} 0 obj\n<< ${body} >>\n`);
  }
  yield write('%PDF-1.4\n');
  yield object('/Type /Catalog /Pages 2 0 R');
  yield write('endobj\n');
  const count = 100;
  const pages = Array.from({ length: count }, (_, index) => `${3 + index * 2} 0 R`);
  yield object(`/Type /Pages /Count ${count} /Kids [${pages.join(' ')}]`);
  yield write('endobj\n');
  for (let i = 0; i < count; i++) {
    yield object(`/Type /Page /Parent 2 0 R /MediaBox [0 0 256 256] /Resources << /XObject << /Image ${i * 2 + 4} 0 R >> >> /Contents ${3 + count * 2} 0 R`);
    yield write('endobj\n');
    yield object('/Type /XObject /Subtype /Image /Width 1024 /Height 1024 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1048576');
    yield write('stream\n');
    yield write(Buffer.alloc(1024 * 1024, 155 + i));
    yield write('\nendstream\nendobj\n');
  }
  const draw = 'q 256 0 0 256 0 0 cm /Image Do Q';
  yield object(`/Length ${draw.length}`);
  yield write(`stream\n${draw}\nendstream\nendobj\n`);
  const xref = offset;
  yield write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const start of offsets.slice(1)) yield write(`${String(start).padStart(10, '0')} 00000 n \n`);
  yield write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

async function startArchive(t, env = {}) {
  const root = await mkdtemp(join(tmpdir(), 'large-directive-'));
  const config = loadConfig({ KAFEDRA_DATA_DIR: root, KAFEDRA_AUTH_ENABLED: 'false', ...env });
  const db = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
  ensureDefaultWorkspace(db);
  const server = createApp({ database: db, config, logger: { info() {}, error() {} } });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/api/directive-archive`;
  const upload = body => fetch(url, {
    method: 'POST', body, duplex: 'half',
    headers: {
      'content-type': 'application/pdf', 'x-file-name': 'scan.pdf',
      'x-directive-date': '2027-02-17', 'x-directive-number': '47',
      'x-directive-title': encodeURIComponent('Практика')
    }
  });
  return { config, db, upload, url };
}

test('Указание с растровым PDF больше 100 МиБ сохраняется потоком и передаётся обработчику', async t => {
  const { db, upload } = await startArchive(t);
  const hash = createHash('sha256');
  const response = await upload(scan(hash));
  const { document } = await response.json();
  assert.equal(response.status, 201);
  assert.equal(document.sha256, hash.digest('hex'));
  const blob = db.get('SELECT size_bytes, storage_path FROM file_blobs WHERE sha256 = ?', document.sha256);
  assert.ok(blob.size_bytes > 100 * 1024 * 1024);
  assert.equal((await stat(blob.storage_path)).size, blob.size_bytes);
  const job = db.get('SELECT status, payload_json FROM jobs WHERE id = ?', document.jobId);
  assert.equal(job.status, 'queued');
  assert.equal(JSON.parse(job.payload_json).versionId, document.versionId);
});

test('При отказе и обрыве потока временная запись закрывается до очистки, следующий файл принимается', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rejected-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chunk = Buffer.alloc(65536, 42);
  const tail = Buffer.from('end');
  const options = { blobDir: join(root, 'blobs'), tempDir: join(root, 'temp'), maxBytes: chunk.length + tail.length };
  const interrupted = new Error('Соединение прервано');
  async function* disconnect() {
    yield chunk;
    yield tail;
    throw interrupted;
  }
  const tooLarge = { code: 'upload_too_large' };
  for (const [input, expected] of [
    [[Buffer.alloc(options.maxBytes + 1)], tooLarge],
    [[chunk, tail, Buffer.from('!')], tooLarge],
    [disconnect(), interrupted]
  ]) {
    await assert.rejects(storeIncomingStream(input, options), expected);
    assert.deepEqual(await readdir(options.tempDir), []);
    assert.deepEqual(await readdir(options.blobDir), []);
  }
  const saved = await storeIncomingStream([chunk, tail], options);
  assert.equal(saved.sizeBytes, options.maxBytes);
  assert.equal(saved.sha256, createHash('sha256').update(chunk).update(tail).digest('hex'));
  assert.deepEqual(await readdir(options.tempDir), []);
});

test('Архив показывает реальный предел сервера и не сохраняет частичный файл при превышении', async t => {
  const limit = 1_200_000;
  const { db, url, upload, config } = await startArchive(t, { KAFEDRA_MAX_UPLOAD_BYTES: String(limit) });
  const archive = await (await fetch(url)).json();
  assert.equal(archive.maxUploadBytes, limit);
  const content = Buffer.alloc(limit + 1, 32);
  content.write('%PDF-1.4\n');
  const rejected = await upload(content);
  assert.equal(rejected.status, 413);
  assert.equal((await rejected.json()).error.code, 'upload_too_large');
  assert.deepEqual(await readdir(config.tempDir), []);
  assert.equal(db.get('SELECT count(*) AS n FROM file_blobs').n, 0);
  assert.equal(db.get('SELECT count(*) AS n FROM directives').n, 0);
  const accepted = await upload(content.subarray(0, limit));
  assert.equal(accepted.status, 201);
  assert.ok((await accepted.json()).document.jobId);
});

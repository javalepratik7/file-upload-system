// Integration tests: real MySQL, MinIO, Redis, ClamAV. The API runs in-process
// (supertest); the WORKER must be running separately (`npm run worker`),
// exactly like production.
//
//   npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { ensureBucket, s3, s3Public } from '../src/lib/storage.js';
import { db } from '../src/lib/mysql.js';
import { redis } from '../src/lib/redis.js';
import { closeQueue } from '../src/lib/queue.js';
import { scanStream } from '../src/services/clamav.js';
import { Readable } from 'node:stream';

const app = createApp({ log: false });
const MB = 1024 * 1024;

// The standard harmless antivirus test string: every scanner flags it as a "virus".
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

let tokenA;
let tokenB;

async function register() {
  const email = `t-${Date.now()}-${Math.random().toString(36).slice(2)}@test.dev`;
  const res = await request(app).post('/api/auth/register').send({ email, password: 'password123' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.token;
}

const api = (method, path, token = tokenA) => request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token}`);

// Does what the browser does for a small file: init -> PUT to MinIO -> complete.
async function uploadSingle(buf, { fileName, mimeType }, token = tokenA) {
  const init = await api('post', '/files/init', token).send({ fileName, mimeType, size: buf.length });
  assert.equal(init.status, 201, JSON.stringify(init.body));
  assert.equal(init.body.mode, 'single');
  const put = await fetch(init.body.uploadUrl, { method: 'PUT', headers: init.body.headers, body: buf });
  assert.equal(put.status, 200, await put.text());
  const done = await api('post', `/files/${init.body.fileId}/complete`, token);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return init.body.fileId;
}

async function waitForStatus(fileId, statuses, token = tokenA, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api('get', `/files/${fileId}`, token);
    if (statuses.includes(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`file ${fileId} never reached ${statuses} (is the worker running?)`);
}

before(async () => {
  await migrate({ log: () => {} });
  await ensureBucket();
  tokenA = await register();
  tokenB = await register();
});

after(async () => {
  await Promise.allSettled([closeQueue(), db.end(), redis.quit()]);
  s3.destroy();
  s3Public.destroy();
});

test('rejects requests without a token', async () => {
  const res = await request(app).get('/api/files');
  assert.equal(res.status, 401);
});

test('rejects disallowed types and oversized files BEFORE issuing a URL', async () => {
  const exe = await api('post', '/files/init').send({ fileName: 'a.exe', mimeType: 'application/x-msdownload', size: 100 });
  assert.equal(exe.status, 415);
  const big = await api('post', '/files/init').send({ fileName: 'a.png', mimeType: 'image/png', size: 101 * MB });
  assert.equal(big.status, 413);
});

test('single upload: PNG goes PENDING -> READY with a thumbnail, then downloads', async () => {
  const png = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#3b82f6' } }).png().toBuffer();
  const fileId = await uploadSingle(png, { fileName: 'blue.png', mimeType: 'image/png' });

  const file = await waitForStatus(fileId, ['READY', 'QUARANTINED', 'FAILED']);
  assert.equal(file.status, 'READY', file.statusReason);
  assert.equal(file.detectedMime, 'image/png');
  assert.ok(file.thumbnailUrl, 'thumbnail generated');

  const dl = await api('get', `/files/${fileId}/download`);
  assert.equal(dl.status, 200);
  const bytes = Buffer.from(await (await fetch(dl.body.url)).arrayBuffer());
  assert.ok(bytes.equals(png), 'downloaded bytes match');
});

test('another user cannot see or download my file', async () => {
  const pdf = Buffer.from('%PDF-1.4\n% hello\n');
  const fileId = await uploadSingle(pdf, { fileName: 'doc.pdf', mimeType: 'application/pdf' });
  assert.equal((await api('get', `/files/${fileId}`, tokenB)).status, 404);
  assert.equal((await api('get', `/files/${fileId}/download`, tokenB)).status, 404);
});

test('download is refused until the file is READY', async () => {
  const pdf = Buffer.from('%PDF-1.4\n% not yet\n');
  const init = await api('post', '/files/init').send({ fileName: 'x.pdf', mimeType: 'application/pdf', size: pdf.length });
  const dl = await api('get', `/files/${init.body.fileId}/download`);
  assert.equal(dl.status, 409);
});

test('complete fails if the bytes were never uploaded', async () => {
  const init = await api('post', '/files/init').send({ fileName: 'ghost.pdf', mimeType: 'application/pdf', size: 1234 });
  const done = await api('post', `/files/${init.body.fileId}/complete`);
  assert.equal(done.status, 409);
});

test('magic bytes: an .exe renamed to .png is QUARANTINED', async () => {
  const fakePng = Buffer.concat([Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'binary'), Buffer.alloc(2000)]);
  const fileId = await uploadSingle(fakePng, { fileName: 'cute-cat.png', mimeType: 'image/png' });
  const file = await waitForStatus(fileId, ['READY', 'QUARANTINED', 'FAILED']);
  assert.equal(file.status, 'QUARANTINED');
  assert.match(file.statusReason, /really|signature|disallowed/);
  assert.equal((await api('get', `/files/${fileId}/download`)).status, 409);
});

test('virus scan: ClamAV flags the EICAR test file, passes clean data', async () => {
  // EICAR is only detected when it IS the file (at offset 0). Uploading it
  // would be quarantined by the magic-byte check first, so we test the
  // scanner directly here: same code path the worker uses.
  const infected = await scanStream(Readable.from([Buffer.from(EICAR)]));
  assert.equal(infected.clean, false);
  assert.match(infected.virus, /eicar/i);
  const clean = await scanStream(Readable.from([Buffer.from('%PDF-1.4\nhello\n')]));
  assert.equal(clean.clean, true);
});

test('an uploaded EICAR file never becomes READY', async () => {
  const fileId = await uploadSingle(Buffer.from(EICAR), { fileName: 'invoice.pdf', mimeType: 'application/pdf' });
  const file = await waitForStatus(fileId, ['READY', 'QUARANTINED', 'FAILED']);
  assert.equal(file.status, 'QUARANTINED');
});

test('multipart: 12 MB file, upload some parts, "crash", resume, complete', async () => {
  const size = 12 * MB;
  const buf = Buffer.alloc(size, 32);
  buf.write('%PDF-1.4\n');

  const init = await api('post', '/files/init').send({ fileName: 'big.pdf', mimeType: 'application/pdf', size });
  assert.equal(init.body.mode, 'multipart');
  const { fileId, partSize, totalParts } = init.body;
  assert.equal(totalParts, 3);

  const putPart = async (n) => {
    const { body } = await api('post', `/files/${fileId}/parts/sign`).send({ partNumbers: [n] });
    const res = await fetch(body.urls[n], { method: 'PUT', body: buf.subarray((n - 1) * partSize, n * partSize) });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('etag'), 'ETag must be readable (CORS ExposeHeaders in the browser)');
  };

  await putPart(1);
  await putPart(3);
  // Completing now must fail: part 2 is missing.
  assert.equal((await api('post', `/files/${fileId}/complete`)).status, 409);

  // "Resume": ask which parts storage already has, upload only the rest.
  const status = await api('get', `/files/${fileId}/parts`);
  const have = status.body.parts.map((p) => p.partNumber);
  assert.deepEqual(have, [1, 3]);
  for (let n = 1; n <= totalParts; n++) if (!have.includes(n)) await putPart(n);

  assert.equal((await api('post', `/files/${fileId}/complete`)).status, 200);
  // Idempotent: a second complete is harmless.
  assert.equal((await api('post', `/files/${fileId}/complete`)).status, 200);
  const file = await waitForStatus(fileId, ['READY', 'QUARANTINED', 'FAILED']);
  assert.equal(file.status, 'READY', file.statusReason);
});

test('quota counts in-progress uploads and blocks going over', async () => {
  const token = await register();
  // Free quota is 5 GB. Two 2 GB + one 1 GB video "inits" reserve all of it,
  // even though no byte has been uploaded yet.
  for (const sizeMB of [2048, 2048, 1024]) {
    const r = await api('post', '/files/init', token).send({ fileName: 'v.mp4', mimeType: 'video/mp4', size: sizeMB * MB });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const over = await api('post', '/files/init', token).send({ fileName: 'last.pdf', mimeType: 'application/pdf', size: 1 * MB });
  assert.equal(over.status, 413);
  assert.match(over.body.error, /quota/i);
});

test('rate limit: 51st upload in an hour gets 429', async () => {
  const token = await register();
  for (let i = 0; i < 50; i++) {
    const r = await api('post', '/files/init', token).send({ fileName: `f${i}.pdf`, mimeType: 'application/pdf', size: 10 });
    assert.equal(r.status, 201);
  }
  const res = await api('post', '/files/init', token).send({ fileName: 'x.pdf', mimeType: 'application/pdf', size: 10 });
  assert.equal(res.status, 429);
  assert.ok(res.headers['retry-after']);
});

test('delete removes the file', async () => {
  const fileId = await uploadSingle(Buffer.from('%PDF-1.4\n'), { fileName: 'bye.pdf', mimeType: 'application/pdf' });
  assert.equal((await api('delete', `/files/${fileId}`)).status, 204);
  assert.equal((await api('get', `/files/${fileId}`)).status, 404);
});

// Same load, but the SCALABLE way: the API only issues URLs; bytes go
// straight to MinIO. Compare the API's memory with the naive test.
//   npm run loadtest:presigned -- --concurrency 20 --sizeMB 50
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    concurrency: { type: 'string', default: '20' },
    sizeMB: { type: 'string', default: '50' },
    url: { type: 'string', default: 'http://localhost:4000' },
  },
});
const N = Number(values.concurrency);
const sizeMB = Number(values.sizeMB);
const base = values.url;

// A throwaway user for the test.
const email = `loadtest-${Date.now()}@example.com`;
const reg = await fetch(`${base}/api/auth/register`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password: 'loadtest-password' }),
}).then((r) => r.json());
const auth = { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' };
const api = (path, opts = {}) => fetch(`${base}/api${path}`, { ...opts, headers: { ...auth, ...opts.headers } });

const stats = async () => (await fetch(`${base}/api/naive/stats`)).json();
await fetch(`${base}/api/naive/stats/reset`, { method: 'POST' });
const before = await stats();
console.log(`Presigned upload: ${N} concurrent x ${sizeMB} MB  (0 MB through Express)`);
console.log(`Server RSS before: ${before.rssMB} MB`);

// Real PDF magic bytes so the worker accepts it ("%PDF-1.4" + padding).
const payload = new Uint8Array(sizeMB * 1024 * 1024).fill(32);
payload.set(new TextEncoder().encode('%PDF-1.4\n'));

async function uploadOne() {
  const init = await api('/files/init', {
    method: 'POST', body: JSON.stringify({ fileName: 'load.pdf', mimeType: 'application/pdf', size: payload.length }),
  }).then((r) => r.json());
  if (!init.fileId) throw new Error(JSON.stringify(init));

  if (init.mode === 'single') {
    await fetch(init.uploadUrl, { method: 'PUT', headers: init.headers, body: payload });
  } else {
    const partNumbers = Array.from({ length: init.totalParts }, (_, i) => i + 1);
    const { urls } = await api(`/files/${init.fileId}/parts/sign`, {
      method: 'POST', body: JSON.stringify({ partNumbers }),
    }).then((r) => r.json());
    await Promise.all(partNumbers.map((n) => fetch(urls[n], {
      method: 'PUT', body: payload.subarray((n - 1) * init.partSize, n * init.partSize),
    })));
  }
  const done = await api(`/files/${init.fileId}/complete`, { method: 'POST' });
  if (!done.ok) throw new Error(await done.text());
}

const monitor = setInterval(async () => {
  const s = await stats().catch(() => null);
  if (s) console.log(`  rss=${s.rssMB} MB  peak=${s.peakRssMB} MB`);
}, 500);
const start = performance.now();
const results = await Promise.allSettled(Array.from({ length: N }, uploadOne));
clearInterval(monitor);

const after = await stats();
const failed = results.filter((r) => r.status === 'rejected');
console.log('\nResults');
console.log(`  succeeded:   ${N - failed.length}/${N}`);
if (failed.length) console.log(`  first error: ${failed[0].reason.message}`);
console.log(`  total time:  ${((performance.now() - start) / 1000).toFixed(1)} s`);
console.log(`  server peak RSS: ${after.peakRssMB} MB (was ${before.rssMB} MB)  <- stays flat`);
console.log(`\nTest user: ${email} (files are being scanned by the worker now)`);

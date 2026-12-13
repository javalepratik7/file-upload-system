// Load test for the NAIVE endpoint: N concurrent uploads through Express.
// Watch the server's memory climb with every concurrent upload.
//   npm run loadtest:naive -- --concurrency 20 --sizeMB 50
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

const stats = async () => (await fetch(`${base}/api/naive/stats`)).json();
await fetch(`${base}/api/naive/stats/reset`, { method: 'POST' });
const before = await stats();
console.log(`Naive upload: ${N} concurrent x ${sizeMB} MB  (${N * sizeMB} MB total through Express)`);
console.log(`Server RSS before: ${before.rssMB} MB`);

const payload = new Uint8Array(sizeMB * 1024 * 1024).fill(97);
const monitor = setInterval(async () => {
  const s = await stats().catch(() => null);
  if (s) console.log(`  active=${s.activeUploads}  rss=${s.rssMB} MB  peak=${s.peakRssMB} MB`);
}, 500);

const start = performance.now();
const results = await Promise.all(Array.from({ length: N }, async (_, i) => {
  const t = performance.now();
  const form = new FormData();
  form.append('file', new Blob([payload], { type: 'application/octet-stream' }), `test-${i}.bin`);
  try {
    const res = await fetch(`${base}/api/naive/upload`, { method: 'POST', body: form });
    return { ok: res.ok, ms: performance.now() - t };
  } catch (err) {
    return { ok: false, ms: performance.now() - t, err: err.message };
  }
}));
clearInterval(monitor);

const after = await stats();
const times = results.map((r) => r.ms).sort((a, b) => a - b);
console.log('\nResults');
console.log(`  succeeded:   ${results.filter((r) => r.ok).length}/${N}`);
console.log(`  total time:  ${((performance.now() - start) / 1000).toFixed(1)} s`);
console.log(`  p50 / max:   ${(times[Math.floor(N / 2)] / 1000).toFixed(1)} s / ${(times.at(-1) / 1000).toFixed(1)} s`);
console.log(`  server peak RSS: ${after.peakRssMB} MB (was ${before.rssMB} MB)  <- grows with concurrency x file size`);

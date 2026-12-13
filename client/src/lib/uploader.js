// The upload engine. Bytes go from the browser STRAIGHT to MinIO/S3 using
// presigned URLs; our API only hands out URLs and records metadata.
//
//   small file (<= 10 MB):  init -> one PUT -> complete
//   large file:             init -> PUT parts in parallel (retry each) -> complete
//                           Resumable: pause, network drop, even a page refresh.
import { api } from './api.js';

const PARALLEL_PARTS = 4;
const MAX_RETRIES = 3;
const RESUME_KEY = 'fus:resumable';

// ---------- resume bookkeeping (survives page refresh) ----------
// The browser can't keep a File across a refresh, so the user re-selects it;
// we recognise it by name + size + lastModified and continue the same upload.
const fingerprint = (file) => `${file.name}:${file.size}:${file.lastModified}`;
const readResume = () => JSON.parse(localStorage.getItem(RESUME_KEY) ?? '{}');
function saveResume(file, fileId) {
  localStorage.setItem(RESUME_KEY, JSON.stringify({ ...readResume(), [fingerprint(file)]: fileId }));
}
function clearResume(file) {
  const all = readResume();
  delete all[fingerprint(file)];
  localStorage.setItem(RESUME_KEY, JSON.stringify(all));
}

// The browser's default MIME guess, with a fallback for files it doesn't know.
function mimeOf(file) {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop().toLowerCase();
  return { mov: 'video/quicktime', mkv: 'video/matroska', webp: 'image/webp', pdf: 'application/pdf' }[ext] ?? 'application/octet-stream';
}

// XMLHttpRequest instead of fetch: fetch still can't report UPLOAD progress.
function putWithProgress(url, body, { headers = {}, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve({ etag: xhr.getResponseHeader('ETag') });
      else reject(Object.assign(new Error(`Storage returned ${xhr.status}`), { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.onabort = () => reject(new DOMException('Upload paused', 'AbortError'));
    if (signal) {
      if (signal.aborted) return xhr.abort();
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(body);
  });
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Upload paused', 'AbortError')); }, { once: true });
});

/**
 * Upload one File. Call again with the same File to resume after pause/failure.
 * onUpdate receives { phase, loaded, total, partsDone, totalParts, message, fileId }.
 */
export async function uploadFile(file, { onUpdate = () => {}, signal } = {}) {
  const total = file.size;
  const mimeType = mimeOf(file);

  // 1. Resume an existing upload, or start a new one.
  let session = null;
  let alreadyUploaded = [];
  const savedId = readResume()[fingerprint(file)];
  if (savedId) {
    try {
      const status = await api(`/files/${savedId}/parts`, { signal });
      if (status.status === 'PENDING') {
        session = { fileId: savedId, mode: 'multipart', partSize: status.partSize, totalParts: status.totalParts };
        alreadyUploaded = status.parts;
      }
    } catch { /* upload expired or deleted: start fresh */ }
    if (!session) clearResume(file);
  }
  if (!session) {
    onUpdate({ phase: 'starting', loaded: 0, total });
    session = await api('/files/init', { method: 'POST', body: { fileName: file.name, mimeType, size: total }, signal });
  }
  const { fileId } = session;

  // 2a. Small file: a single presigned PUT.
  if (session.mode === 'single') {
    onUpdate({ phase: 'uploading', loaded: 0, total, fileId });
    await putWithProgress(session.uploadUrl, file, {
      headers: session.headers, // Content-Type is part of the signature: must match
      signal,
      onProgress: (loaded) => onUpdate({ phase: 'uploading', loaded, total, fileId }),
    });
  } else {
    // 2b. Large file: parallel parts, each retried on its own.
    saveResume(file, fileId);
    const { partSize, totalParts } = session;
    const done = new Set(alreadyUploaded.map((p) => p.partNumber));
    const inFlight = new Map(); // partNumber -> bytes sent so far
    const partBytes = (n) => Math.min(partSize, total - (n - 1) * partSize);
    let doneBytes = [...done].reduce((sum, n) => sum + partBytes(n), 0);

    const report = (message) => onUpdate({
      phase: 'uploading',
      loaded: doneBytes + [...inFlight.values()].reduce((a, b) => a + b, 0),
      total, fileId, partsDone: done.size, totalParts, message,
    });
    report(done.size ? `Resuming: ${done.size}/${totalParts} parts already uploaded` : undefined);

    const queue = [];
    for (let n = 1; n <= totalParts; n++) if (!done.has(n)) queue.push(n);

    async function uploadPart(n) {
      const blob = file.slice((n - 1) * partSize, n * partSize); // no copy: a view of the file
      for (let attempt = 1; ; attempt++) {
        try {
          // Sign just-in-time, so a URL never expires while waiting in the queue.
          const { urls } = await api(`/files/${fileId}/parts/sign`, { method: 'POST', body: { partNumbers: [n] }, signal });
          await putWithProgress(urls[n], blob, {
            signal,
            onProgress: (loaded) => { inFlight.set(n, loaded); report(); },
          });
          inFlight.delete(n);
          done.add(n);
          doneBytes += blob.size;
          report();
          return;
        } catch (err) {
          inFlight.delete(n);
          if (err.name === 'AbortError' || attempt > MAX_RETRIES) throw err;
          report(`Part ${n} failed (${err.message}), retry ${attempt}/${MAX_RETRIES}...`);
          await sleep(1000 * 2 ** (attempt - 1), signal); // 1s, 2s, 4s
        }
      }
    }

    // A tiny worker pool: PARALLEL_PARTS loops pulling from the same queue.
    await Promise.all(Array.from({ length: PARALLEL_PARTS }, async () => {
      while (queue.length) await uploadPart(queue.shift());
    }));
  }

  // 3. Tell the API we're done. It verifies the bytes and queues the scan.
  onUpdate({ phase: 'finishing', loaded: total, total, fileId });
  const result = await api(`/files/${fileId}/complete`, { method: 'POST', signal });
  clearResume(file);
  onUpdate({ phase: 'done', loaded: total, total, fileId, status: result.status });
  return fileId;
}

export async function cancelUpload(file, fileId) {
  clearResume(file);
  if (fileId) await api(`/files/${fileId}/abort`, { method: 'POST' }).catch(() => {});
}

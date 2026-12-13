// The user's files with live status. While anything is still being processed
// we poll every 2 s (simple and reliable; SSE/WebSockets would push instead).
import { useEffect } from 'react';
import { api, formatBytes } from '../lib/api.js';

const BADGE = {
  PENDING: 'Uploading',
  UPLOADED: 'Queued',
  SCANNING: 'Scanning…',
  READY: 'Ready',
  QUARANTINED: 'Quarantined',
  FAILED: 'Failed',
};
const IN_PROGRESS = new Set(['UPLOADED', 'SCANNING']);

export default function FileList({ files, total, reload }) {
  const busy = files.some((f) => IN_PROGRESS.has(f.status));
  useEffect(() => {
    if (!busy) return undefined;
    const t = setInterval(reload, 2000);
    return () => clearInterval(t);
  }, [busy, reload]);

  async function download(f) {
    // Ask the API for a 15-minute signed URL, then let the browser fetch it from storage.
    try {
      const { url } = await api(`/files/${f.id}/download`);
      window.location.assign(url);
    } catch (err) {
      alert(err.message);
    }
  }

  async function remove(f) {
    if (!confirm(`Delete "${f.name}"? This cannot be undone.`)) return;
    await api(`/files/${f.id}`, { method: 'DELETE' }).catch((err) => alert(err.message));
    reload();
  }

  return (
    <section className="card">
      <div className="row">
        <h2>My files</h2>
        <span className="muted small">{total} file{total === 1 ? '' : 's'}</span>
      </div>
      {files.length === 0 ? (
        <p className="muted">No files yet.</p>
      ) : (
        <ul className="files">
          {files.map((f) => (
            <li key={f.id}>
              <div className="thumb">
                {f.thumbnailUrl ? <img src={f.thumbnailUrl} alt="" /> : <span>{(f.name.split('.').pop() || '?').slice(0, 4).toUpperCase()}</span>}
              </div>
              <div className="info">
                <span className="name" title={f.name}>{f.name}</span>
                <span className="muted small">
                  {formatBytes(f.size)} · {f.uploadType} · {new Date(f.createdAt).toLocaleString()}
                </span>
                {f.statusReason && <span className="small reason">{f.statusReason}</span>}
                {f.status === 'PENDING' && f.uploadType === 'multipart' && (
                  <span className="muted small">Interrupted? Choose the same file again to resume.</span>
                )}
              </div>
              <span className={`badge ${f.status}`}>{BADGE[f.status]}</span>
              <span className="actions">
                <button disabled={f.status !== 'READY'} onClick={() => download(f)}>Download</button>
                <button onClick={() => remove(f)}>Delete</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

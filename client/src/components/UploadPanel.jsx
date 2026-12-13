// Drop zone + one row per upload with progress, pause/resume and cancel.
import { useRef, useState } from 'react';
import { uploadFile, cancelUpload } from '../lib/uploader.js';
import { formatBytes } from '../lib/api.js';

let nextId = 1;

export default function UploadPanel({ onUploaded }) {
  const [items, setItems] = useState([]); // { id, file, state, loaded, total, message, fileId }
  const [dragging, setDragging] = useState(false);
  const controllers = useRef(new Map());
  const inputRef = useRef(null);

  const patch = (id, fields) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...fields } : it)));

  async function run(item) {
    const controller = new AbortController();
    controllers.current.set(item.id, controller);
    patch(item.id, { state: 'uploading', error: null });
    try {
      await uploadFile(item.file, {
        signal: controller.signal,
        onUpdate: (u) => patch(item.id, {
          loaded: u.loaded, total: u.total, fileId: u.fileId ?? item.fileId,
          message: u.message ?? (u.phase === 'finishing' ? 'Verifying…' : undefined),
          parts: u.totalParts ? `${u.partsDone}/${u.totalParts} parts` : null,
        }),
      });
      patch(item.id, { state: 'done', message: 'Uploaded: scanning in background' });
      onUploaded();
    } catch (err) {
      if (err.name === 'AbortError') patch(item.id, { state: 'paused', message: 'Paused' });
      else patch(item.id, { state: 'error', message: err.message });
      onUploaded(); // the list shows the PENDING row
    } finally {
      controllers.current.delete(item.id);
    }
  }

  function addFiles(fileList) {
    const added = [...fileList].map((file) => ({ id: nextId++, file, state: 'queued', loaded: 0, total: file.size }));
    setItems((list) => [...added, ...list]);
    added.forEach(run);
  }

  const pause = (it) => controllers.current.get(it.id)?.abort();
  const resume = (it) => run(it);
  async function cancel(it) {
    controllers.current.get(it.id)?.abort();
    await cancelUpload(it.file, it.fileId);
    setItems((list) => list.filter((x) => x.id !== it.id));
    onUploaded();
  }

  return (
    <section className="card">
      <h2>Upload</h2>
      <div
        className={`dropzone ${dragging ? 'dragging' : ''}`}
        onClick={() => inputRef.current.click()}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
      >
        <strong>Drop files here</strong> or click to choose
        <span className="muted small">Images &amp; PDFs up to 100 MB, videos up to 2 GB. Over 10 MB uploads in resumable 5 MB chunks.</span>
        <input ref={inputRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
      </div>

      {items.length > 0 && (
        <ul className="uploads">
          {items.map((it) => {
            const pct = it.total ? Math.floor((it.loaded / it.total) * 100) : 0;
            return (
              <li key={it.id} className={it.state}>
                <div className="row">
                  <span className="name" title={it.file.name}>{it.file.name}</span>
                  <span className="muted small">{formatBytes(it.loaded)} / {formatBytes(it.total)}{it.parts && ` · ${it.parts}`}</span>
                </div>
                <div className="bar"><div style={{ width: `${pct}%` }} /></div>
                <div className="row">
                  <span className={`small ${it.state === 'error' ? 'error' : 'muted'}`}>{it.message ?? `${pct}%`}</span>
                  <span className="actions">
                    {it.state === 'uploading' && <button onClick={() => pause(it)}>Pause</button>}
                    {(it.state === 'paused' || it.state === 'error') && <button onClick={() => resume(it)}>{it.state === 'error' ? 'Retry' : 'Resume'}</button>}
                    {it.state !== 'done' && <button onClick={() => cancel(it)}>Cancel</button>}
                    {it.state === 'done' && <button onClick={() => setItems((l) => l.filter((x) => x.id !== it.id))}>Clear</button>}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

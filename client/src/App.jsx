import { useCallback, useEffect, useState } from 'react';
import { api, auth } from './lib/api.js';
import AuthForm from './components/AuthForm.jsx';
import UploadPanel from './components/UploadPanel.jsx';
import FileList from './components/FileList.jsx';
import StatsBar from './components/StatsBar.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [checking, setChecking] = useState(Boolean(auth.token));
  const [storage, setStorage] = useState(null);
  const [files, setFiles] = useState([]);
  const [total, setTotal] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);

  const logout = useCallback(() => {
    auth.token = null;
    setUser(null);
    setFiles([]);
  }, []);

  useEffect(() => {
    window.addEventListener('fus:logout', logout);
    return () => window.removeEventListener('fus:logout', logout);
  }, [logout]);

  // Restore the session on page load.
  useEffect(() => {
    if (!auth.token) return;
    api('/auth/me')
      .then((me) => { setUser(me.user); setStorage(me.storage); })
      .catch(() => logout())
      .finally(() => setChecking(false));
  }, [logout]);

  const reload = useCallback(async () => {
    const [list, me] = await Promise.all([api('/files?pageSize=50'), api('/auth/me')]);
    setFiles(list.files);
    setTotal(list.total);
    setStorage(me.storage);
    setRefreshKey((k) => k + 1);
  }, []);

  useEffect(() => {
    if (user) reload().catch(() => {});
  }, [user, reload]);

  return (
    <main className="page">
      <header className="top">
        <div>
          <h1>File Upload System</h1>
          <p className="muted small">Presigned URLs · resumable multipart · virus scanning · async processing</p>
        </div>
        {user && (
          <div className="who">
            <span className="small">{user.email} <span className="muted">({user.plan})</span></span>
            <button onClick={logout}>Log out</button>
          </div>
        )}
      </header>

      {checking ? <p className="muted">Loading…</p> : !user ? (
        <AuthForm onLogin={setUser} />
      ) : (
        <>
          <StatsBar storage={storage} refreshKey={refreshKey} />
          <UploadPanel onUploaded={() => reload().catch(() => {})} />
          <FileList files={files} total={total} reload={reload} />
        </>
      )}
    </main>
  );
}

// Storage quota + system status (health and worker queue).
import { useEffect, useState } from 'react';
import { api, formatBytes } from '../lib/api.js';

export default function StatsBar({ storage, refreshKey }) {
  const [health, setHealth] = useState(null);
  const [stats, setStats] = useState(null);

  useEffect(() => {
    fetch('/api/health').then((r) => r.json()).then(setHealth).catch(() => setHealth(null));
    api('/admin/stats').then(setStats).catch(() => setStats(null));
  }, [refreshKey]);

  const pct = storage ? Math.min(100, (storage.used / storage.quota) * 100) : 0;

  return (
    <section className="card stats">
      <div>
        <h3>Storage</h3>
        <div className="bar"><div style={{ width: `${pct}%` }} /></div>
        <span className="muted small">
          {storage ? `${formatBytes(storage.used)} of ${formatBytes(storage.quota)} used` : '…'}
        </span>
      </div>
      <div>
        <h3>Services</h3>
        <div className="pills">
          {health ? Object.entries(health.services).map(([name, s]) => (
            <span key={name} className={`pill ${s.status}`} title={s.error ?? `${s.latencyMs ?? '-'} ms`}>{name}</span>
          )) : <span className="pill down">API unreachable</span>}
        </div>
      </div>
      <div>
        <h3>Worker queue</h3>
        {stats ? (
          <span className="muted small">
            {stats.queue.workers} worker{stats.queue.workers === 1 ? '' : 's'} · {stats.queue.waiting} waiting ·{' '}
            {stats.queue.active} active · {stats.queue.failed} failed
          </span>
        ) : <span className="muted small">…</span>}
        {stats?.queue.workers === 0 && <p className="error small">No worker running: start it with npm run worker</p>}
      </div>
    </section>
  );
}

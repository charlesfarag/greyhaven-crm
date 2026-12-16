import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate, STATUS_LABELS, tz } from '../api';
import { useSession, ws } from '../session';

export function TaskRow({ t, onChange }: { t: any; onChange: () => void }) {
  const s = useSession();
  const [err, setErr] = useState('');
  const complete = async () => {
    try { await api(ws(s, `/tasks/${t.id}`), { method: 'PATCH', body: { version: t.version, status: 'completed' } }); onChange(); }
    catch (e) { setErr((e as Error).message); }
  };
  return (
    <li className={t.status !== 'open' ? 'done' : ''}>
      {t.status === 'open' ? <button onClick={complete} title="Mark complete">✓</button> : <span className="tick">✓</span>}
      <span>{t.title}</span>
      {t.accountName && <Link to={`/accounts/${t.accountId}`}>{t.accountName}</Link>}
      <span className="muted">{t.status === 'completed' ? `done by ${t.completedByName} · ${fmtDate(t.completedAt)}` : `${t.ownerName} · due ${fmtDate(t.dueAt)}`}</span>
      {err && <span className="error">{err}</span>}
    </li>
  );
}

export function Today() {
  const s = useSession();
  const [d, setD] = useState<any>(null);
  const load = useCallback(() => api(ws(s, `/today?tz=${encodeURIComponent(tz)}`)).then(setD), [s]);
  useEffect(() => { load(); }, [load]);
  if (!d) return <p>Loading…</p>;
  const section = (title: string, items: any[], empty: string) => (
    <section><h2>{title} <span className="count">{items.length}</span></h2>
      {items.length ? <ul className="tasks">{items.map((t) => <TaskRow key={t.id} t={t} onChange={load} />)}</ul> : <p className="muted">{empty}</p>}
    </section>
  );
  return (
    <div>
      <h1>Today</h1>
      {section('Overdue', d.overdue, 'Nothing overdue.')}
      {section('Due today', d.dueToday, 'Nothing else due today.')}
      {section('Next 7 days', d.upcoming, 'Nothing scheduled.')}
      <section><h2>My accounts with no next step <span className="count">{d.accountsWithoutNextStep.length}</span></h2>
        <ul className="plain">{d.accountsWithoutNextStep.map((a: any) => (
          <li key={a.id}><Link to={`/accounts/${a.id}`}>{a.displayName}</Link> <span className="pill">{STATUS_LABELS[a.prospectingStatus]}</span></li>
        ))}</ul>
      </section>
      <p className="muted small">Meetings and technical review requests arrive with later milestones.</p>
    </div>
  );
}

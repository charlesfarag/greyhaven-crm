import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate, STATUS_LABELS, tz } from '../api';
import { useSession, ws } from '../session';
import { STAGE_LABELS, type Stage } from '@domain/pipeline';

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
      {t.opportunityName && <Link to={`/opportunities/${t.opportunityId}`}>{t.opportunityName}</Link>}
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
      <section><h2>My deals with no next step <span className="count">{d.opportunitiesWithoutNextStep.length}</span></h2>
        <ul className="plain">{d.opportunitiesWithoutNextStep.map((o: any) => (
          <li key={o.id}><Link to={`/opportunities/${o.id}`}>{o.name}</Link> <span className="muted">{o.accountName}</span> <span className="pill">{STAGE_LABELS[o.stage as Stage]}</span></li>
        ))}</ul>
      </section>
      {d.technicalReviewRequests.length > 0 && (
        <section><h2>Technical review requests <span className="count">{d.technicalReviewRequests.length}</span></h2>
          <ul className="plain">{d.technicalReviewRequests.map((o: any) => (
            <li key={o.id}><Link to={`/opportunities/${o.id}`}>{o.name}</Link> <span className="muted">{o.accountName} · requested {fmtDate(o.updatedAt)}</span></li>
          ))}</ul>
        </section>
      )}
      <p className="muted small">Upcoming meetings arrive with the Fastmail calendar milestone.</p>
    </div>
  );
}

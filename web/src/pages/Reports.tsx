import { useEffect, useState } from 'react';
import { api } from '../api';
import { useSession, ws } from '../session';
import { formatMinor, STAGE_LABELS, type Stage } from '@domain/pipeline';

export function Reports() {
  const s = useSession();
  const [asOf, setAsOf] = useState('');
  const [from, setFrom] = useState('');
  const [r, setR] = useState<any>(null);
  useEffect(() => {
    const p = new URLSearchParams();
    if (asOf) p.set('asOf', asOf); if (from) p.set('from', from);
    api(ws(s, `/reports/summary?${p}`)).then(setR);
  }, [s, asOf, from]);
  if (!r) return <p>Loading…</p>;
  const cur: string[] = r.currencies;

  return (
    <div>
      <div className="row between"><h1>Reports</h1>
        <div className="row">
          <label className="small">Period from<input type="date" value={from || r.from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="small">As of<input type="date" value={asOf || r.asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
        </div>
      </div>

      {cur.map((c) => (
        <section key={c}>
          <h2>{c}</h2>
          <div className="tiles">
            <Tile label="Qualified ARR pipeline" value={formatMinor(r.qualifiedArrPipeline[c].knownMinor, c)}
              sub={`${r.qualifiedArrPipeline[c].pricedCount} priced · ${r.qualifiedArrPipeline[c].unpricedCount} unpriced${r.qualifiedArrPipeline[c].estimateMinor ? ` · ${formatMinor(r.qualifiedArrPipeline[c].estimateMinor, c)} of it estimated` : ''}`}
              help="Expected recurring annual value on open opportunities at Solution fit or later. Unpriced deals are counted, not valued at zero." />
            <Tile label="Signed recurring bookings" value={formatMinor(r.signedRecurringBookings[c].minor, c)}
              sub={`${r.signedRecurringBookings[c].lines} signed recurring lines, including future starts`}
              help="Annualized committed recurring value in signed contracts that have not ended." />
            <Tile label="Live ARR" value={formatMinor(r.liveArr[c].minor, c)} sub={`${r.liveArr[c].lines} activated lines in effect on ${r.asOf}`}
              help="Annualized recurring value on activated lines within their effective dates." />
            <Tile label="One-time bookings" value={formatMinor(r.oneTimeBookings[c].totalMinor, c)}
              sub={`Pilots ${formatMinor(r.oneTimeBookings[c].pilotMinor, c)} · Projects ${formatMinor(r.oneTimeBookings[c].projectMinor, c)}`}
              help={`Signed pilot and project fees from ${r.from} to ${r.asOf}. Never part of ARR.`} />
            {r.passThrough[c].minor > 0 && <Tile label="Pass-through" value={formatMinor(r.passThrough[c].minor, c)} sub="Not ARR, not services bookings" />}
          </div>
        </section>
      ))}

      <h2>Open pipeline by stage</h2>
      <table className="dense">
        <thead><tr><th>Stage</th><th>Open</th><th>Unpriced</th>{cur.map((c) => <th key={c}>Known value {c}</th>)}<th>Avg days in stage</th><th>Oldest</th><th>No next step</th></tr></thead>
        <tbody>{r.byStage.map((b: any) => (
          <tr key={b.stage}>
            <td>{STAGE_LABELS[b.stage as Stage]}{!b.inQualifiedPipeline && <div className="muted small">Visible, excluded from qualified pipeline</div>}</td>
            <td>{b.count}</td><td>{b.unpricedCount}</td>
            {cur.map((c) => <td key={c}>{formatMinor(b.knownMinor[c] ?? 0, c)}</td>)}
            <td>{b.avgDaysInStage == null ? '—' : Math.round(b.avgDaysInStage)}</td>
            <td>{b.oldestDaysInStage == null ? '—' : Math.round(b.oldestDaysInStage)}</td>
            <td>{b.missingNextStep ? <span className="pill warn">{b.missingNextStep}</span> : 0}</td>
          </tr>
        ))}</tbody>
      </table>

      <h2>Outcomes {r.from} to {r.asOf}</h2>
      <p>Won {r.outcomes.won} · Lost {r.outcomes.lost} · Win rate {r.outcomes.winRate == null ? '—' : `${Math.round(r.outcomes.winRate * 100)}%`}
        {r.outcomes.wonWithoutRecurring > 0 && <span className="muted"> · {r.outcomes.wonWithoutRecurring} won with no recurring line (e.g. pilot-only)</span>}</p>
      <ul className="muted small">{r.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
    </div>
  );
}

function Tile({ label, value, sub, help }: { label: string; value: string; sub?: string; help?: string }) {
  return (
    <div className="tile" title={help}>
      <div className="muted small">{label}</div>
      <div className="big">{value}</div>
      {sub && <div className="small muted">{sub}</div>}
      {help && <div className="small help">{help}</div>}
    </div>
  );
}

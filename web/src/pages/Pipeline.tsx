import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useSession, ws } from '../session';
import { CURRENCIES, formatMinor, isQualifiedStage, missingForStage, STAGE_LABELS, STAGES, type Requirement, type Stage } from '@domain/pipeline';
import { daysSince, factsFrom, fmtDay, VALUE_BASIS_LABELS } from '../opp';

export function canEditOpp(s: ReturnType<typeof useSession>, o: { ownerUserId: string | null }) {
  return ['admin', 'sales_manager'].includes(s.role) || (s.role === 'sales_rep' && o.ownerUserId === s.user.id);
}

interface Blocked { opp: any; stage: Stage; missing: Requirement[]; fromServer?: boolean; message?: string }

export function Pipeline() {
  const s = useSession();
  const [view, setView] = useState<'board' | 'list'>(() => (localStorage.getItem('pipelineView') as 'board' | 'list') ?? 'board');
  const [q, setQ] = useState('');
  const [owner, setOwner] = useState('');
  const [productLine, setProductLine] = useState('');
  const [lines, setLines] = useState<any[]>([]);
  const [rows, setRows] = useState<any[] | null>(null);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [lossReason, setLossReason] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);

  const load = useCallback(() => {
    const p = new URLSearchParams();
    if (q) p.set('q', q); if (owner) p.set('owner', owner); if (productLine) p.set('productLine', productLine);
    return api(ws(s, `/opportunities?${p}`)).then((r) => setRows(r.opportunities));
  }, [s, q, owner, productLine]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { api(ws(s, '/product-lines')).then((r) => setLines(r.productLines)); }, [s]);
  useEffect(() => { localStorage.setItem('pipelineView', view); }, [view]);

  /** Same rule the API applies. We check first only to explain; the server still decides. */
  const move = async (o: any, stage: Stage, extra: Record<string, unknown> = {}) => {
    if (o.stage === stage) return;
    if (!canEditOpp(s, o)) return setBlocked({ opp: o, stage, missing: [], message: 'Only the owner or a sales manager can move this opportunity.' });
    if (['closed_won', 'closed_lost'].includes(o.stage) && !['admin', 'sales_manager'].includes(s.role)) {
      return setBlocked({ opp: o, stage, missing: [], message: 'Only a sales manager can reopen a closed opportunity.' });
    }
    if (['closed_won', 'closed_lost'].includes(o.stage) && !extra.reason) {
      return setBlocked({ opp: o, stage, missing: [{ field: 'reason', message: 'Give a reason for reopening.' }] });
    }
    const missing = missingForStage(stage, { ...factsFrom(o), ...(extra.lossReason ? { lossReason: extra.lossReason as string } : {}) });
    if (missing.length) return setBlocked({ opp: o, stage, missing });
    try {
      await api(ws(s, `/opportunities/${o.id}`), { method: 'PATCH', body: { version: o.version, stage, ...extra } });
      setBlocked(null); setLossReason(''); await load();
    } catch (x) {
      const e = x as ApiError;
      if (e.code === 'stage_requirements') setBlocked({ opp: o, stage, missing: e.details, fromServer: true });
      else if (e.code === 'version_conflict') { setBlocked({ opp: o, stage, missing: [], message: 'Someone else changed this opportunity. The board has been refreshed; try again.' }); await load(); }
      else setBlocked({ opp: o, stage, missing: [], message: e.message });
    }
  };

  if (!rows) return <p>Loading…</p>;
  const byStage = (st: Stage) => rows.filter((o) => o.stage === st);

  return (
    <div>
      <div className="row between">
        <h1>Pipeline</h1>
        <div className="row">
          <div className="toggle">
            <button className={view === 'board' ? 'on' : ''} onClick={() => setView('board')}>Board</button>
            <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')}>List</button>
          </div>
        </div>
      </div>
      <div className="row filters">
        <input placeholder="Search opportunity or account" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={owner} onChange={(e) => setOwner(e.target.value)}><option value="">Everyone</option><option value="me">Mine</option></select>
        {lines.length > 0 && <select value={productLine} onChange={(e) => setProductLine(e.target.value)}><option value="">All product lines</option>
          {lines.map((l) => <option key={l.key} value={l.key}>{l.label}</option>)}</select>}
        <span className="muted small">New opportunities start from an account record, after a real buyer conversation.</span>
      </div>

      {blocked && (
        <div className="error blocked">
          <div className="row between">
            <strong>{blocked.opp.name}: {blocked.message ?? `cannot move to ${STAGE_LABELS[blocked.stage]} yet`}</strong>
            <button className="link" onClick={() => setBlocked(null)}>Dismiss</button>
          </div>
          {blocked.missing.length > 0 && <ul>{blocked.missing.filter((m) => m.field !== 'lossReason' && m.field !== 'reason').map((m) => <li key={m.field}>{m.message}</li>)}</ul>}
          {blocked.missing.some((m) => m.field === 'lossReason') && (
            <div className="row"><input autoFocus placeholder="Loss reason" value={lossReason} onChange={(e) => setLossReason(e.target.value)} />
              <button className="primary" disabled={!lossReason.trim()} onClick={() => move(blocked.opp, 'closed_lost', { lossReason })}>Close as lost</button></div>
          )}
          {blocked.missing.some((m) => m.field === 'reason') && (
            <div className="row"><input autoFocus placeholder="Reason for reopening" value={lossReason} onChange={(e) => setLossReason(e.target.value)} />
              <button className="primary" disabled={lossReason.trim().length < 3} onClick={() => move(blocked.opp, blocked.stage, { reason: lossReason })}>Reopen</button></div>
          )}
          <Link to={`/opportunities/${blocked.opp.id}`}>Open the record to add the evidence</Link>
        </div>
      )}

      {view === 'board' ? (
        <div className="board">
          {STAGES.map((st) => {
            const items = byStage(st);
            return (
              <section key={st} className={`col ${dragId ? 'droppable' : ''}`}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); const o = rows.find((x) => x.id === e.dataTransfer.getData('text/plain')); setDragId(null); if (o) move(o, st); }}>
                <header>
                  <div className="row between"><strong>{STAGE_LABELS[st]}</strong><span className="count">{items.length}</span></div>
                  <ColumnTotals items={items} stage={st} />
                </header>
                {items.map((o) => (
                  <article key={o.id} className="opp-card" draggable={canEditOpp(s, o)}
                    onDragStart={(e) => { e.dataTransfer.setData('text/plain', o.id); setDragId(o.id); }} onDragEnd={() => setDragId(null)}>
                    <Link to={`/opportunities/${o.id}`}><strong>{o.name}</strong></Link>
                    <div className="small"><Link to={`/accounts/${o.accountId}`}>{o.accountName}</Link></div>
                    <div className="small"><Value o={o} /></div>
                    <div className="small muted">{o.ownerName ?? 'Unassigned'}{o.targetDecisionDate && ` · decide ${fmtDay(o.targetDecisionDate)}`}</div>
                    {['closed_won', 'closed_lost'].includes(o.stage) ? null : o.hasOpenNextStep
                      ? <div className="small">Next: {o.nextStepTitle} <span className="muted">({fmtDay(o.nextStepDueAt?.slice(0, 10))})</span></div>
                      : <div className="small"><span className="pill warn">No next step</span></div>}
                    {canEditOpp(s, o) && (
                      <select className="small move" value="" aria-label="Move to stage" onChange={(e) => e.target.value && move(o, e.target.value as Stage)}>
                        <option value="">Move to…</option>
                        {STAGES.filter((x) => x !== o.stage).map((x) => <option key={x} value={x}>{STAGE_LABELS[x]}</option>)}
                      </select>
                    )}
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      ) : (
        <table className="dense">
          <thead><tr><th>Opportunity</th><th>Account</th><th>Stage</th><th>Days in stage</th><th>Expected ARR</th><th>Owner</th><th>Next step</th><th>Decision</th><th>Blockers</th></tr></thead>
          <tbody>{rows.map((o) => (
            <tr key={o.id}>
              <td><Link to={`/opportunities/${o.id}`}>{o.name}</Link></td>
              <td><Link to={`/accounts/${o.accountId}`}>{o.accountName}</Link></td>
              <td><span className="pill">{STAGE_LABELS[o.stage as Stage]}</span></td>
              <td>{daysSince(o.stageEnteredAt)}</td>
              <td><Value o={o} /></td>
              <td>{o.ownerName ?? <span className="muted">Unassigned</span>}</td>
              <td>{['closed_won', 'closed_lost'].includes(o.stage) ? '' : o.hasOpenNextStep ? `${o.nextStepTitle} (${fmtDay(o.nextStepDueAt?.slice(0, 10))})` : <span className="pill warn">None</span>}</td>
              <td>{fmtDay(o.targetDecisionDate)}</td>
              <td className="small">{o.blockers ?? ''}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {!rows.length && <p className="muted">No opportunities yet. Open an account and choose “New opportunity” after a buyer conversation identifies a specific workflow.</p>}
    </div>
  );
}

export function Value({ o }: { o: any }) {
  if (o.expectedArrMinor == null) return <span className="pill">Unpriced</span>;
  return <>{formatMinor(o.expectedArrMinor, o.currency)} ARR <span className={`pill ${o.valueBasis === 'estimate' ? 'warn' : ''}`}>{VALUE_BASIS_LABELS[o.valueBasis]}</span></>;
}

function ColumnTotals({ items, stage }: { items: any[]; stage: Stage }) {
  const unpriced = items.filter((o) => o.expectedArrMinor == null).length;
  const totals = CURRENCIES.map((c) => [c, items.filter((o) => o.currency === c && o.expectedArrMinor != null)
    .reduce((n, o) => n + o.expectedArrMinor, 0)] as const).filter(([, v]) => v > 0);
  if (stage === 'closed_won' || stage === 'closed_lost') return null;
  return (
    <div className="small muted">
      {totals.map(([c, v]) => <div key={c}>{formatMinor(v, c)}</div>)}
      {unpriced > 0 && <div>{unpriced} unpriced</div>}
      {!isQualifiedStage(stage) && <div>Not in qualified pipeline</div>}
    </div>
  );
}

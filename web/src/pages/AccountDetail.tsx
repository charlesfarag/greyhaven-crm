import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, fmtDate, STATUS_LABELS } from '../api';
import { useSession, ws } from '../session';
import { TaskRow } from './Today';
import { FieldErrors } from './Accounts';
import { Value } from './Pipeline';
import { STAGE_LABELS, type Stage } from '@domain/pipeline';

const EDITABLE = ['displayName', 'prospectingStatus', 'ownerUserId', 'workflowHypothesis', 'icpTags', 'fitFlags',
  'sizeGuideException', 'sizeNote', 'employeeCountMin', 'employeeCountMax', 'source', 'externalRef'] as const;

function tomorrow9() { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; }
const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function AccountDetail() {
  const s = useSession();
  const { id } = useParams();
  const [d, setD] = useState<any>(null);
  const [draft, setDraft] = useState<any>(null);
  const [conflict, setConflict] = useState<any>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const [history, setHistory] = useState<any[] | null>(null);
  const load = useCallback(async () => {
    const r = await api(ws(s, `/accounts/${id}`));
    setD(r); setDraft(null); setConflict(null);
  }, [s, id]);
  useEffect(() => { load(); }, [load]);
  if (!d) return <p>Loading…</p>;
  const a = d.account;
  const canEdit = ['admin', 'sales_manager'].includes(s.role) || (s.role === 'sales_rep' && a.ownerUserId === s.user.id);
  const needsReason = ['admin', 'sales_manager'].includes(s.role) && a.ownerUserId && a.ownerUserId !== s.user.id;

  const save = async () => {
    setErr(null);
    const body: any = { version: a.version };
    for (const k of EDITABLE) if (JSON.stringify(draft[k]) !== JSON.stringify(a[k])) body[k] = draft[k];
    if (draft.reason) body.reason = draft.reason;
    try { await api(ws(s, `/accounts/${id}`), { method: 'PATCH', body }); await load(); }
    catch (x) {
      const e = x as ApiError;
      if (e.code === 'version_conflict') setConflict(e.details.current); else setErr(e);
    }
  };
  const field = (k: string, label: string, type: 'text' | 'number' | 'list' = 'text') => (
    <label>{label}
      <input type={type === 'number' ? 'number' : 'text'}
        value={type === 'list' ? (draft[k] ?? []).join(', ') : draft[k] ?? ''}
        onChange={(e) => setDraft({ ...draft, [k]: type === 'list' ? e.target.value.split(',').map((x) => x.trim()).filter(Boolean)
          : type === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value || null })} />
    </label>
  );

  return (
    <div className="detail">
      <div className="row between">
        <h1>{a.displayName} {a.archivedAt && <span className="pill">Archived</span>}</h1>
        <span className="pill big">{STATUS_LABELS[a.prospectingStatus]}</span>
      </div>
      <p className="muted">{a.domains.join(' · ')} · Owner: {a.ownerName ?? 'Unassigned'} · v{a.version} · updated {fmtDate(a.updatedAt)}</p>
      {d.duplicateCandidates.length > 0 && (
        <div className="warn">Possible duplicates for review: {d.duplicateCandidates.map((x: any) => (
          <Link key={x.id} to={`/accounts/${x.id}`}> {x.displayName} ({x.reason.replace('_', ' ')})</Link>))}
        </div>
      )}

      <div className="grid">
        <div>
          <LogActivity accountId={a.id} contacts={d.contacts} onDone={load} />
          <section><h2>Tasks</h2><ul className="tasks">{d.tasks.map((t: any) => <TaskRow key={t.id} t={t} onChange={load} />)}</ul></section>
          <section><h2>Activity</h2>
            {d.notes.map((n: any) => (
              <article key={n.id} className="note"><div className="muted small">{n.authorName} · {fmtDate(n.createdAt)}</div><p>{n.body}</p>
                {n.sourceMessageRef && <div className="small">Ref: {n.sourceMessageRef}</div>}</article>
            ))}
            {!d.notes.length && <p className="muted">No activity yet.</p>}
          </section>
        </div>
        <div>
          <section className="card">
            <div className="row between"><h2>Details</h2>
              {canEdit && !draft && <button onClick={() => setDraft({ ...a })}>Edit</button>}</div>
            {conflict && (
              <div className="error">Someone else saved this account after you opened it, so your changes were not saved.
                Current values: status {STATUS_LABELS[conflict.prospectingStatus]}, owner {conflict.ownerName ?? 'none'}, workflow “{conflict.workflowHypothesis ?? ''}”.
                <div className="row"><button onClick={() => { setD({ ...d, account: conflict }); setDraft({ ...draft, version: conflict.version }); setConflict(null); }}>Keep my edits on top of the latest</button>
                  <button onClick={load}>Discard my edits</button></div>
              </div>
            )}
            {draft ? (
              <div className="form">
                {field('displayName', 'Company')}
                <label>Prospecting status<select value={draft.prospectingStatus} onChange={(e) => setDraft({ ...draft, prospectingStatus: e.target.value })}>
                  {Object.entries(STATUS_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
                {['admin', 'sales_manager'].includes(s.role) && (
                  <label>Owner<select value={draft.ownerUserId ?? ''} onChange={(e) => setDraft({ ...draft, ownerUserId: e.target.value || null })}>
                    <option value="">Unassigned</option>{s.members.filter((m) => m.active).map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}</select></label>
                )}
                {field('workflowHypothesis', 'Workflow hypothesis')}
                {field('icpTags', 'ICP tags', 'list')}
                {field('fitFlags', 'Fit flags', 'list')}
                <label className="check"><input type="checkbox" checked={draft.sizeGuideException} onChange={(e) => setDraft({ ...draft, sizeGuideException: e.target.checked })} /> Size guide exception</label>
                {field('sizeNote', 'Size note')}
                <div className="row">{field('employeeCountMin', 'Staff min (blank = unknown)', 'number')}{field('employeeCountMax', 'Staff max', 'number')}</div>
                {field('source', 'Source')}
                {field('externalRef', 'External account ID')}
                {needsReason && field('reason', 'Reason for correction (required)')}
                {err && <FieldErrors err={err} />}
                <div className="row"><button className="primary" onClick={save}>Save</button><button onClick={() => { setDraft(null); setErr(null); }}>Cancel</button></div>
              </div>
            ) : (
              <dl>
                <dt>Workflow hypothesis</dt><dd>{a.workflowHypothesis ?? '—'}</dd>
                <dt>ICP tags</dt><dd>{a.icpTags.join(', ') || '—'}</dd>
                <dt>Fit flags</dt><dd>{a.fitFlags.join(', ') || '—'} {a.sizeGuideException && <span className="pill warn">Size exception</span>}</dd>
                <dt>Size</dt><dd>{a.employeeCountMin == null && a.employeeCountMax == null ? 'Unknown' : `${a.employeeCountMin ?? '?'}–${a.employeeCountMax ?? '?'} staff`} {a.sizeNote && `· ${a.sizeNote}`}</dd>
                <dt>Locations</dt><dd>{a.locations.map((l: any, i: number) => <div key={i}>{[l.city, l.province].filter(Boolean).join(', ')} <span className="muted">({l.locationBasis.replace('_', ' ')})</span></div>)}{!a.locations.length && '—'}</dd>
                <dt>Source</dt><dd>{a.source ?? '—'}</dd>
                <dt>External ID</dt><dd>{a.externalRef ?? '—'}</dd>
              </dl>
            )}
          </section>
          <Opportunities accountId={a.id} rows={d.opportunities} />
          <section><h2>Contacts</h2>
            <ul className="plain">{d.contacts.map((c: any) => <li key={c.id}>{c.fullName} <span className="muted">{c.title}</span> {c.suppressed && <span className="pill warn">Suppressed</span>}</li>)}</ul>
            <Link to={`/contacts?accountId=${a.id}`}>Add or view contacts</Link>
          </section>
          <Evidence accountId={a.id} rows={d.evidence} onDone={load} />
          <section><h2>History</h2>
            {history ? (
              <ul className="plain small">{history.map((h) => <li key={h.id}>{fmtDate(h.createdAt)} · {h.actorName} · {h.action}{h.reason && ` — “${h.reason}”`}</li>)}</ul>
            ) : <button onClick={() => api(ws(s, `/history/account/${a.id}`)).then((r) => setHistory(r.events))}>Show change history</button>}
          </section>
        </div>
      </div>
    </div>
  );
}

function Opportunities({ accountId, rows }: { accountId: string; rows: any[] }) {
  const s = useSession();
  const nav = useNavigate();
  const [f, setF] = useState<{ name: string; workflow: string; next: string; due: string } | null>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const canCreate = ['admin', 'sales_manager', 'sales_rep'].includes(s.role);
  const create = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      const r = await api(ws(s, '/opportunities'), { method: 'POST', body: {
        accountId, name: f!.name, workflow: f!.workflow || null,
        nextStep: f!.next ? { title: f!.next, dueAt: new Date(f!.due).toISOString() } : undefined,
      } });
      nav(`/opportunities/${r.opportunity.id}`);
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <section><h2>Opportunities</h2>
      <ul className="plain">{rows.map((o) => (
        <li key={o.id}><Link to={`/opportunities/${o.id}`}>{o.name}</Link> <span className="pill">{STAGE_LABELS[o.stage as Stage]}</span> <span className="small"><Value o={o} /></span></li>
      ))}</ul>
      {canCreate && !f && <button onClick={() => setF({ name: '', workflow: '', next: '', due: toLocalInput(tomorrow9()) })}>New opportunity</button>}
      {f && (
        <form className="card" onSubmit={create}>
          <p className="muted small">Create an opportunity after a real buyer conversation identifies a specific problem or workflow. Prospecting status stays on the account.</p>
          <label>Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Workflow hypothesis<textarea rows={2} required value={f.workflow} onChange={(e) => setF({ ...f, workflow: e.target.value })} /></label>
          <div className="row"><label>Next step<input required value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
            <label>Due<input type="datetime-local" value={f.due} onChange={(e) => setF({ ...f, due: e.target.value })} /></label></div>
          {err && <FieldErrors err={err} />}
          <div className="row"><button className="primary">Create in Discovery</button><button type="button" onClick={() => setF(null)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}

function LogActivity({ accountId, contacts, onDone }: { accountId: string; contacts: any[]; onDone: () => void }) {
  const s = useSession();
  const [note, setNote] = useState('');
  const [contactId, setContactId] = useState('');
  const [next, setNext] = useState('');
  const [due, setDue] = useState(toLocalInput(tomorrow9()));
  const [err, setErr] = useState<ApiError | null>(null);
  if (s.role === 'viewer') return null;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api(ws(s, `/accounts/${accountId}/log`), { method: 'POST', body: {
        note, contactId: contactId || null,
        nextStep: next ? { title: next, dueAt: new Date(due).toISOString() } : undefined,
      } });
      setNote(''); setNext(''); onDone();
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <form className="card log" onSubmit={submit}>
      <h2>Log a call or note</h2>
      <textarea required rows={3} placeholder="What did the buyer tell you?" value={note} onChange={(e) => setNote(e.target.value)} />
      {contacts.length > 0 && <select value={contactId} onChange={(e) => setContactId(e.target.value)}><option value="">No specific contact</option>
        {contacts.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}</select>}
      <div className="row"><input placeholder="Next step (optional)" value={next} onChange={(e) => setNext(e.target.value)} />
        <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></div>
      {err && <FieldErrors err={err} />}
      <button className="primary">Save</button>
    </form>
  );
}

function Evidence({ accountId, rows, onDone }: { accountId: string; rows: any[]; onDone: () => void }) {
  const s = useSession();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ field: '', claim: '', sourceUrl: '', researchDate: '', originalValue: '' });
  const [err, setErr] = useState<ApiError | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api(ws(s, `/accounts/${accountId}/evidence`), { method: 'POST', body: {
        field: f.field, claim: f.claim, sourceUrl: f.sourceUrl || null, researchDate: f.researchDate || null, originalValue: f.originalValue || null,
      } });
      setOpen(false); onDone();
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <section><h2>Research evidence</h2>
      <ul className="plain small">{rows.map((r) => (
        <li key={r.id}><strong>{r.field}</strong>: {r.claim} <span className={`pill ${r.verification === 'verified' ? 'ok' : ''}`}>{r.verification}</span>
          <div className="muted">{r.sourceUrl ? <a href={r.sourceUrl} target="_blank" rel="noreferrer noopener">{r.sourceUrl}</a> : r.sourceFile} · {r.researchDate ?? 'undated'} · by {r.createdByName}</div></li>
      ))}</ul>
      {s.role !== 'viewer' && (open ? (
        <form className="card" onSubmit={submit}>
          <input required placeholder="Field (e.g. size, HQ, workflow)" value={f.field} onChange={(e) => setF({ ...f, field: e.target.value })} />
          <input required placeholder="Claim" value={f.claim} onChange={(e) => setF({ ...f, claim: e.target.value })} />
          <input required type="url" placeholder="Source URL" value={f.sourceUrl} onChange={(e) => setF({ ...f, sourceUrl: e.target.value })} />
          <div className="row"><input type="date" value={f.researchDate} onChange={(e) => setF({ ...f, researchDate: e.target.value })} />
            <input placeholder="Original value" value={f.originalValue} onChange={(e) => setF({ ...f, originalValue: e.target.value })} /></div>
          {err && <FieldErrors err={err} />}
          <button className="primary">Add evidence</button>
        </form>
      ) : <button onClick={() => setOpen(true)}>Add evidence</button>)}
    </section>
  );
}

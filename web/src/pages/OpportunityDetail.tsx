import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, fmtDate } from '../api';
import { useSession, ws } from '../session';
import { TaskRow } from './Today';
import { FieldErrors } from './Accounts';
import { canEditOpp, Value } from './Pipeline';
import {
  annualizedRecurringMinor, CURRENCIES, formatMinor, missingForPilotStatus, missingForStage, OPEN_STAGES, parseMoneyToMinor,
  PILOT_STATUSES, STAGE_LABELS, STAGES, type OpportunityFacts, type Stage,
} from '@domain/pipeline';
import {
  BUYING_ROLE_LABELS, COST_BASIS_LABELS, factsFrom, FEASIBILITY_LABELS, fmtDay, INTERVAL_LABELS, KIND_LABELS,
  PILOT_STATUS_LABELS, VALUE_BASIS_LABELS,
} from '../opp';

type FieldType = 'text' | 'textarea' | 'date' | 'money' | 'select' | 'member' | 'lines';
interface FieldDef { key: string; label: string; type?: FieldType; options?: Record<string, string>; hint?: string }

const MANAGERS = ['admin', 'sales_manager'];

function tomorrow9() { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; }
const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const minorToInput = (m: number | null | undefined) => (m == null ? '' : (m / 100).toFixed(2).replace(/\.00$/, ''));

export function OpportunityDetail() {
  const s = useSession();
  const { id } = useParams();
  const [d, setD] = useState<any>(null);
  const [productLines, setProductLines] = useState<any[]>([]);
  const [stageErr, setStageErr] = useState<{ stage: Stage; missing: { field: string; message: string }[]; message?: string } | null>(null);
  const [reason, setReason] = useState('');
  const [history, setHistory] = useState<any[] | null>(null);
  const load = useCallback(async () => { setD(await api(ws(s, `/opportunities/${id}`))); setHistory(null); }, [s, id]);
  useEffect(() => { load(); api(ws(s, '/product-lines')).then((r) => setProductLines(r.productLines)); }, [load, s]);
  if (!d) return <p>Loading…</p>;
  const o = d.opportunity;
  const facts: OpportunityFacts = d.facts;
  const canEdit = canEditOpp(s, o);
  const canTech = canEdit || (s.role === 'solutions_engineer' && o.solutionsEngineerUserId === s.user.id);
  const closed = o.stage === 'closed_won' || o.stage === 'closed_lost';
  const nextOpen = OPEN_STAGES[OPEN_STAGES.indexOf(o.stage) + 1];

  const moveTo = async (stage: Stage) => {
    setStageErr(null);
    if (closed && !MANAGERS.includes(s.role)) return setStageErr({ stage, missing: [], message: 'Only a sales manager can reopen a closed opportunity.' });
    if (closed && reason.trim().length < 3) return setStageErr({ stage, missing: [{ field: 'reason', message: 'Give a reason for reopening (box below).' }] });
    const missing = missingForStage(stage, facts);
    if (missing.length) return setStageErr({ stage, missing });
    try {
      await api(ws(s, `/opportunities/${o.id}`), { method: 'PATCH', body: { version: o.version, stage, ...(closed ? { reason } : {}) } });
      setReason(''); await load();
    } catch (x) {
      const e = x as ApiError;
      setStageErr({ stage, missing: e.code === 'stage_requirements' ? e.details : [], message: e.code === 'version_conflict' ? 'Someone else saved this opportunity; reloaded. Try again.' : e.message });
      if (e.code === 'version_conflict') await load();
    }
  };

  const lineOptions = Object.fromEntries(productLines.filter((l) => l.active || o.productLines.includes(l.key)).map((l) => [l.key, l.label]));

  return (
    <div className="detail">
      <div className="row between">
        <h1>{o.name}</h1>
        <span className="pill big">{STAGE_LABELS[o.stage as Stage]}</span>
      </div>
      <p className="muted"><Link to={`/accounts/${o.accountId}`}>{o.accountName}</Link> · Owner: {o.ownerName ?? 'Unassigned'}
        {o.solutionsEngineerName && ` · Engineer: ${o.solutionsEngineerName}`} · <Value o={o} /> · v{o.version}
        {o.parentOpportunityId && <> · Follows <Link to={`/opportunities/${o.parentOpportunityId}`}>{o.parentOpportunityName}</Link></>}
        {d.followOns.length > 0 && <> · Follow-on: {d.followOns.map((f: any) => <Link key={f.id} to={`/opportunities/${f.id}`}> {f.name}</Link>)}</>}
      </p>

      <section className="card">
        <h2>Stage</h2>
        <ol className="stepper">
          {STAGES.map((st) => {
            const missing = missingForStage(st, facts);
            const current = st === o.stage;
            return (
              <li key={st} className={`${current ? 'current' : ''} ${missing.length ? '' : 'ready'}`}>
                <button disabled={current || !canEdit} onClick={() => moveTo(st)} title={missing.map((m) => m.message).join('\n')}>
                  {STAGE_LABELS[st]}{!current && (missing.length ? <span className="muted small"> · {missing.length} missing</span> : <span className="tick"> ✓</span>)}
                </button>
              </li>
            );
          })}
        </ol>
        {nextOpen && !closed && (() => {
          const missing = missingForStage(nextOpen, facts);
          return missing.length
            ? <div className="small">To reach <strong>{STAGE_LABELS[nextOpen]}</strong>: <ul>{missing.map((m) => <li key={m.field}>{m.message}</li>)}</ul></div>
            : <div className="small">Ready for <strong>{STAGE_LABELS[nextOpen]}</strong>.</div>;
        })()}
        {!closed && !facts.hasOpenNextStep && <div className="warn small">No open next step. Log the latest conversation with a dated next step below.</div>}
        {closed && MANAGERS.includes(s.role) && <label>Reason for reopening (managers)<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>}
        {stageErr && (
          <div className="error">{stageErr.message ?? `Not moved to ${STAGE_LABELS[stageErr.stage]}.`}
            {stageErr.missing.length > 0 && <ul>{stageErr.missing.map((m) => <li key={m.field}>{m.message}</li>)}</ul>}</div>
        )}
      </section>

      <div className="grid">
        <div>
          <EditableSection title="Overview" o={o} facts={facts} canEdit={canEdit} onSaved={load} fields={[
            { key: 'name', label: 'Name' },
            { key: 'workflow', label: 'Business workflow being improved', type: 'textarea' },
            { key: 'ownerUserId', label: 'Owner', type: 'member' },
            { key: 'solutionsEngineerUserId', label: 'Solutions engineer', type: 'member' },
            { key: 'productLines', label: 'Product / service lines', type: 'lines', options: lineOptions },
            { key: 'expectedArrMinor', label: 'Expected recurring annual value (blank = unpriced, 0 = none)', type: 'money' },
            { key: 'currency', label: 'Currency', type: 'select', options: Object.fromEntries(CURRENCIES.map((c) => [c, c])) },
            { key: 'valueBasis', label: 'Value basis', type: 'select', options: { '': '—', ...VALUE_BASIS_LABELS } },
            { key: 'targetDecisionDate', label: 'Target decision date', type: 'date' },
          ]} />
          <EditableSection title="Qualification" o={o} facts={facts} canEdit={canEdit} onSaved={load} fields={[
            { key: 'confirmedProblem', label: 'Problem the buyer confirmed', type: 'textarea' },
            { key: 'currentCost', label: 'What the process costs today (time, errors, delay, risk)', type: 'textarea' },
            { key: 'currentCostBasis', label: 'Where the cost figures came from', type: 'select', options: COST_BASIS_LABELS },
            { key: 'incumbentTools', label: 'Tools or providers already in use', type: 'textarea' },
            { key: 'gapToAddress', label: 'Gap Greyhaven is asked to address', type: 'textarea' },
            { key: 'buyingPath', label: 'Buying path: who signs, procurement and security review', type: 'textarea' },
            { key: 'approvalCriteria', label: 'What would make the buyer approve a pilot or deployment', type: 'textarea' },
            { key: 'blockers', label: 'Legal, procurement or security blockers', type: 'textarea' },
          ]} />
          <EditableSection title="Technical review" o={o} facts={facts} canEdit={canTech} onSaved={load} fields={[
            { key: 'systemsAndData', label: 'Systems and data sources involved', type: 'textarea' },
            { key: 'constraints', label: 'Access, residency, confidentiality and deployment constraints', type: 'textarea' },
            { key: 'feasibilityStatus', label: 'Feasibility', type: 'select', options: FEASIBILITY_LABELS,
              hint: 'Reps can request a review; only the assigned solutions engineer or an admin records the verdict.' },
            { key: 'feasibilityNotes', label: 'Feasibility notes', type: 'textarea' },
            { key: 'deliveryEffort', label: 'Delivery effort', type: 'textarea' },
            { key: 'openUnknowns', label: 'What remains unknown', type: 'textarea' },
          ]} footer={o.feasibilityReviewedByName && <p className="muted small">Reviewed by {o.feasibilityReviewedByName} · {fmtDate(o.feasibilityReviewedAt)}</p>} />
          <EditableSection title="Proposal and close" o={o} facts={facts} canEdit={canEdit} onSaved={load} fields={[
            { key: 'scope', label: 'Defined scope', type: 'textarea' },
            { key: 'proposalRef', label: 'Proposal and version under review' },
            { key: 'signedAgreementRef', label: 'Signed agreement reference' },
            { key: 'lossReason', label: 'Loss reason' },
            { key: 'revisitDate', label: 'Revisit date', type: 'date' },
          ]} />
        </div>
        <div>
          <LogOnOpportunity o={o} contacts={d.contacts} onDone={load} />
          <section><h2>Next steps</h2><ul className="tasks">{d.tasks.map((t: any) => <TaskRow key={t.id} t={t} onChange={load} />)}</ul>
            {!d.tasks.length && <p className="muted">None yet.</p>}</section>
          <BuyingCommittee o={o} rows={d.contacts} canEdit={canEdit} onDone={load} />
          <Pilots o={o} rows={d.pilots} contacts={d.contacts} canEdit={canTech} onDone={load} />
          <RevenueLines o={o} rows={d.revenueLines} pilots={d.pilots} canEdit={canEdit} onDone={load} />
          <section><h2>Activity</h2>
            {d.notes.map((n: any) => (
              <article key={n.id} className="note"><div className="muted small">{n.authorName} · {fmtDate(n.createdAt)}</div><p>{n.body}</p></article>
            ))}
            {!d.notes.length && <p className="muted">No notes on this opportunity yet.</p>}
          </section>
          <section><h2>History</h2>
            {history ? (
              <ul className="plain small">{history.map((h) => <li key={h.id}>{fmtDate(h.createdAt)} · {h.actorName} · {h.action.replace('_', ' ')}
                {h.action === 'stage_change' && ` → ${STAGE_LABELS[h.after.stage as Stage]}`}{h.reason && ` — “${h.reason}”`}</li>)}</ul>
            ) : s.role !== 'viewer' && <button onClick={() => api(ws(s, `/history/opportunity/${o.id}`)).then((r) => setHistory(r.events))}>Show change history</button>}
          </section>
        </div>
      </div>
    </div>
  );
}

/** A section of the record with its own edit mode. Shows, while editing, what the next stage would still need. */
function EditableSection({ title, o, facts, fields, canEdit, onSaved, footer }: {
  title: string; o: any; facts: OpportunityFacts; fields: FieldDef[]; canEdit: boolean; onSaved: () => void; footer?: React.ReactNode;
}) {
  const s = useSession();
  const [draft, setDraft] = useState<any>(null);
  const [money, setMoney] = useState('');
  const [err, setErr] = useState<ApiError | null>(null);
  const [conflict, setConflict] = useState<any>(null);
  const [base, setBase] = useState<any>(null); // latest saved values after a conflict, when keeping my edits
  const needsReason = MANAGERS.includes(s.role) && o.ownerUserId && o.ownerUserId !== s.user.id;
  const members = s.members.filter((m) => m.active);

  const start = () => { setDraft({ ...o, reason: '' }); setMoney(minorToInput(o.expectedArrMinor)); setErr(null); setConflict(null); setBase(null); };
  const save = async () => {
    setErr(null);
    const cur = base ?? o;
    const body: any = { version: cur.version };
    for (const f of fields) {
      let v = draft[f.key];
      if (f.type === 'money') {
        const p = parseMoneyToMinor(money);
        if (p === 'invalid') return setErr(new ApiError(400, 'invalid', 'Enter an amount such as 120000 or 120,000.50'));
        v = p;
      }
      if (f.type === 'select' && v === '') v = null;
      if (JSON.stringify(v ?? null) !== JSON.stringify(cur[f.key] ?? null)) body[f.key] = v === '' ? null : v;
    }
    if ('expectedArrMinor' in body && body.expectedArrMinor === null) body.valueBasis = null;
    if (draft.reason) body.reason = draft.reason;
    try { await api(ws(s, `/opportunities/${o.id}`), { method: 'PATCH', body }); setDraft(null); setBase(null); onSaved(); }
    catch (x) {
      const e = x as ApiError;
      if (e.code === 'version_conflict') setConflict(e.details.current); else setErr(e);
    }
  };
  const nextOpen = OPEN_STAGES[OPEN_STAGES.indexOf(o.stage) + 1];
  const draftFacts = draft ? { ...facts, ...pick(factsFrom({ ...o, ...draft }), ['workflow', 'confirmedProblem', 'buyingPath', 'scope', 'targetDecisionDate', 'proposalRef', 'signedAgreementRef', 'lossReason', 'feasibilityStatus', 'ownerUserId']) } : facts;

  const display = (f: FieldDef) => {
    const v = o[f.key];
    if (f.type === 'money') return v == null ? 'Unpriced' : formatMinor(v, o.currency);
    if (f.type === 'member') return o[f.key === 'ownerUserId' ? 'ownerName' : 'solutionsEngineerName'] ?? '—';
    if (f.type === 'select') return f.options?.[v ?? ''] ?? v ?? '—';
    if (f.type === 'date') return fmtDay(v);
    if (f.type === 'lines') return (v as string[]).map((k) => f.options?.[k] ?? k).join(', ') || '—';
    return v || '—';
  };
  const input = (f: FieldDef) => {
    const set = (v: unknown) => setDraft({ ...draft, [f.key]: v });
    switch (f.type) {
      case 'textarea': return <textarea rows={2} value={draft[f.key] ?? ''} onChange={(e) => set(e.target.value || null)} />;
      case 'date': return <input type="date" value={draft[f.key] ?? ''} onChange={(e) => set(e.target.value || null)} />;
      case 'money': return <input inputMode="decimal" placeholder="Unpriced" value={money} onChange={(e) => setMoney(e.target.value)} />;
      case 'select': return <select value={draft[f.key] ?? ''} onChange={(e) => set(e.target.value)}>{Object.entries(f.options!).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
      case 'member': return <select value={draft[f.key] ?? ''} onChange={(e) => set(e.target.value || null)} disabled={f.key === 'ownerUserId' && !MANAGERS.includes(s.role)}>
        <option value="">Unassigned</option>{members.map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}</select>;
      case 'lines': return <div className="row">{Object.entries(f.options!).map(([k, l]) => (
        <label key={k} className="check"><input type="checkbox" checked={draft[f.key].includes(k)}
          onChange={(e) => set(e.target.checked ? [...draft[f.key], k] : draft[f.key].filter((x: string) => x !== k))} /> {l}</label>))}
        {!Object.keys(f.options!).length && <span className="muted small">An admin can add product lines in Settings.</span>}</div>;
      default: return <input value={draft[f.key] ?? ''} onChange={(e) => set(e.target.value || null)} />;
    }
  };

  return (
    <section className="card">
      <div className="row between"><h2>{title}</h2>{canEdit && !draft && <button onClick={start}>Edit</button>}</div>
      {conflict && (
        <div className="error">Someone else ({conflict.ownerName ? `owner ${conflict.ownerName}` : 'a teammate'}) saved this opportunity after you opened it, so your changes were not saved.
          Their version is now at stage {STAGE_LABELS[conflict.stage as Stage]}.
          <div className="row"><button onClick={() => { setBase(conflict); setConflict(null); }}>Keep my edits on top of the latest</button>
            <button onClick={() => { setDraft(null); setConflict(null); onSaved(); }}>Discard my edits</button></div></div>
      )}
      {draft ? (
        <div className="form">
          {fields.map((f) => <label key={f.key}>{f.label}{input(f)}{f.hint && <span className="small">{f.hint}</span>}</label>)}
          {needsReason && <label>Reason for correction (required, you are not the owner)<input value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} /></label>}
          {nextOpen && (() => {
            const m = missingForStage(nextOpen, draftFacts);
            return <p className="small muted">With these changes, {STAGE_LABELS[nextOpen]} {m.length ? `still needs: ${m.map((x) => x.message).join(' ')}` : 'has all its evidence.'}</p>;
          })()}
          {err && <FieldErrors err={err} />}
          <div className="row"><button className="primary" onClick={save}>Save</button><button onClick={() => setDraft(null)}>Cancel</button></div>
        </div>
      ) : (
        <dl>{fields.map((f) => <Fragment key={f.key}><dt>{f.label}</dt><dd className="pre">{display(f)}</dd></Fragment>)}</dl>
      )}
      {footer}
    </section>
  );
}

function pick<T extends object>(o: T, keys: (keyof T)[]): Partial<T> {
  return Object.fromEntries(keys.map((k) => [k, o[k]])) as Partial<T>;
}

function LogOnOpportunity({ o, contacts, onDone }: { o: any; contacts: any[]; onDone: () => void }) {
  const s = useSession();
  const [note, setNote] = useState('');
  const [next, setNext] = useState('');
  const [due, setDue] = useState(toLocalInput(tomorrow9()));
  const [contactId, setContactId] = useState('');
  const [err, setErr] = useState<ApiError | null>(null);
  if (s.role === 'viewer') return null;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api(ws(s, `/accounts/${o.accountId}/log`), { method: 'POST', body: {
        note, opportunityId: o.id, contactId: contactId || null,
        nextStep: next ? { title: next, dueAt: new Date(due).toISOString() } : undefined,
      } });
      setNote(''); setNext(''); onDone();
    } catch (x) { setErr(x as ApiError); }
  };
  const unique = [...new Map(contacts.map((c) => [c.contactId, c])).values()];
  return (
    <form className="card log" onSubmit={submit}>
      <h2>Log a call and the next step</h2>
      <textarea required rows={3} placeholder="What did the buyer tell you?" value={note} onChange={(e) => setNote(e.target.value)} />
      {unique.length > 0 && <select value={contactId} onChange={(e) => setContactId(e.target.value)}><option value="">No specific contact</option>
        {unique.map((c) => <option key={c.contactId} value={c.contactId}>{c.fullName}</option>)}</select>}
      <div className="row"><input placeholder="Next buyer-agreed step" value={next} onChange={(e) => setNext(e.target.value)} />
        <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></div>
      {err && <FieldErrors err={err} />}
      <button className="primary">Save</button>
    </form>
  );
}

function BuyingCommittee({ o, rows, canEdit, onDone }: { o: any; rows: any[]; canEdit: boolean; onDone: () => void }) {
  const s = useSession();
  const [contacts, setContacts] = useState<any[]>([]);
  const [f, setF] = useState({ contactId: '', role: 'business_owner' });
  const [err, setErr] = useState<ApiError | null>(null);
  useEffect(() => { if (canEdit) api(ws(s, `/contacts?accountId=${o.accountId}`)).then((r) => setContacts(r.contacts)); }, [s, o.accountId, canEdit]);
  const run = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); onDone(); } catch (x) { setErr(x as ApiError); } };
  return (
    <section><h2>Buying committee</h2>
      <ul className="plain">{rows.map((c) => (
        <li key={c.id}>{c.fullName} <span className="muted">{c.title}</span> <span className="pill">{BUYING_ROLE_LABELS[c.role]}</span>
          {c.suppressed && <span className="pill warn">Suppressed</span>}
          {canEdit && <button className="link small" onClick={() => run(() => api(ws(s, `/opportunities/${o.id}/contacts/${c.id}`), { method: 'DELETE', body: {} }))}> remove</button>}</li>
      ))}</ul>
      {!rows.length && <p className="muted small">Roles are per opportunity: the same person can play a different role on another deal.</p>}
      {canEdit && (
        <div className="row">
          <select value={f.contactId} onChange={(e) => setF({ ...f, contactId: e.target.value })}><option value="">Choose an account contact…</option>
            {contacts.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}</select>
          <select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{Object.entries(BUYING_ROLE_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <button disabled={!f.contactId} onClick={() => run(() => api(ws(s, `/opportunities/${o.id}/contacts`), { method: 'POST', body: f }))}>Add</button>
          <Link className="small" to={`/contacts?accountId=${o.accountId}`}>New contact</Link>
        </div>
      )}
      {err && <FieldErrors err={err} />}
    </section>
  );
}

const PILOT_FIELDS: FieldDef[] = [
  { key: 'name', label: 'Name' }, { key: 'scope', label: 'Scope', type: 'textarea' }, { key: 'baseline', label: 'Baseline', type: 'textarea' },
  { key: 'successMetric', label: 'Success metric' }, { key: 'target', label: 'Target' },
  { key: 'acceptanceCriteria', label: 'Acceptance criteria', type: 'textarea' }, { key: 'startDate', label: 'Start', type: 'date' },
  { key: 'endDate', label: 'End', type: 'date' }, { key: 'decisionDate', label: 'Decision date', type: 'date' },
  { key: 'results', label: 'Actual results', type: 'textarea' },
];

function Pilots({ o, rows, contacts, canEdit, onDone }: { o: any; rows: any[]; contacts: any[]; canEdit: boolean; onDone: () => void }) {
  const s = useSession();
  const [editing, setEditing] = useState<any>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const sponsors = [...new Map(contacts.map((c) => [c.contactId, c])).values()];
  const save = async () => {
    setErr(null);
    const missing = missingForPilotStatus(editing.status, editing);
    if (missing.length) return setErr(new ApiError(422, 'pilot_requirements', `The pilot cannot be marked ${PILOT_STATUS_LABELS[editing.status]} yet.`, missing));
    const body: any = {};
    for (const k of [...PILOT_FIELDS.map((f) => f.key), 'status', 'sponsorContactId']) body[k] = editing[k] === '' ? null : editing[k] ?? null;
    try {
      if (editing.id) await api(ws(s, `/pilots/${editing.id}`), { method: 'PATCH', body: { ...body, version: editing.version } });
      else await api(ws(s, `/opportunities/${o.id}/pilots`), { method: 'POST', body });
      setEditing(null); onDone();
    } catch (x) { setErr(x as ApiError); }
  };
  return (
    <section><h2>Pilots</h2>
      <p className="muted small">Optional and linked to this opportunity, not a stage. Pilot fees go in Revenue lines as one-time bookings.</p>
      {rows.map((p) => (
        <article key={p.id} className="note">
          <div className="row between"><strong>{p.name}</strong><span className="pill">{PILOT_STATUS_LABELS[p.status]}</span></div>
          <div className="small">Sponsor: {p.sponsorName ?? '—'} · Metric: {p.successMetric ?? '—'} · Target: {p.target ?? '—'} · Decision {fmtDay(p.decisionDate)}</div>
          {p.results && <p className="small">Results: {p.results}</p>}
          {canEdit && <button className="link small" onClick={() => setEditing({ ...p })}>Edit</button>}
        </article>
      ))}
      {canEdit && !editing && <button onClick={() => setEditing({ name: '', status: 'proposed', sponsorContactId: '' })}>Add pilot</button>}
      {editing && (
        <div className="card form">
          <label>Status<select value={editing.status} onChange={(e) => setEditing({ ...editing, status: e.target.value })}>
            {PILOT_STATUSES.map((st) => <option key={st} value={st}>{PILOT_STATUS_LABELS[st]}</option>)}</select></label>
          <label>Sponsor<select value={editing.sponsorContactId ?? ''} onChange={(e) => setEditing({ ...editing, sponsorContactId: e.target.value || null })}>
            <option value="">—</option>{sponsors.map((c) => <option key={c.contactId} value={c.contactId}>{c.fullName}</option>)}</select>
            {!sponsors.length && <span className="small">Add the sponsor to the buying committee first.</span>}</label>
          {PILOT_FIELDS.map((f) => (
            <label key={f.key}>{f.label}
              {f.type === 'textarea' ? <textarea rows={2} value={editing[f.key] ?? ''} onChange={(e) => setEditing({ ...editing, [f.key]: e.target.value })} />
                : <input type={f.type === 'date' ? 'date' : 'text'} value={editing[f.key] ?? ''} onChange={(e) => setEditing({ ...editing, [f.key]: e.target.value })} />}
            </label>
          ))}
          {err && <FieldErrors err={err} />}
          <div className="row"><button className="primary" onClick={save}>Save pilot</button><button onClick={() => { setEditing(null); setErr(null); }}>Cancel</button></div>
        </div>
      )}
    </section>
  );
}

function RevenueLines({ o, rows, pilots, canEdit, onDone }: { o: any; rows: any[]; pilots: any[]; canEdit: boolean; onDone: () => void }) {
  const s = useSession();
  const isManager = MANAGERS.includes(s.role);
  const blank = { kind: 'recurring', description: '', currency: o.currency, amount: '', recurringInterval: 'year', pilotId: '', startDate: '', endDate: '' };
  const [f, setF] = useState<any>(null);
  const [sign, setSign] = useState<any>(null);
  const [err, setErr] = useState<ApiError | null>(null);
  const run = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); setF(null); setSign(null); onDone(); } catch (x) { setErr(x as ApiError); } };
  const add = () => {
    const amountMinor = parseMoneyToMinor(f.amount);
    if (amountMinor === 'invalid') return setErr(new ApiError(400, 'invalid', 'Enter an amount such as 25000 or 25,000.50'));
    run(() => api(ws(s, `/opportunities/${o.id}/revenue-lines`), { method: 'POST', body: {
      kind: f.kind, description: f.description, currency: f.currency, amountMinor,
      recurringInterval: f.kind === 'recurring' ? f.recurringInterval : null, pilotId: f.kind === 'pilot' && f.pilotId ? f.pilotId : null,
      startDate: f.startDate || null, endDate: f.endDate || null,
    } }));
  };
  return (
    <section><h2>Revenue lines</h2>
      <p className="muted small">Pilot and project fees are one-time and never count toward ARR. Amounts are net of tax.</p>
      <table className="dense small">
        <thead><tr><th>Line</th><th>Amount</th><th>Annualized</th><th>Status</th><th>Dates</th><th></th></tr></thead>
        <tbody>{rows.map((l) => {
          const annual = annualizedRecurringMinor(l);
          return (
            <tr key={l.id}>
              <td>{l.description}<div className="muted">{KIND_LABELS[l.kind]}</div></td>
              <td>{formatMinor(l.amountMinor, l.currency)} {l.recurringInterval && INTERVAL_LABELS[l.recurringInterval]}</td>
              <td>{l.kind === 'recurring' ? (annual == null ? 'Unpriced' : formatMinor(annual, l.currency)) : <span className="muted">Not ARR</span>}</td>
              <td><span className={`pill ${l.status === 'signed' ? 'ok' : ''}`}>{l.status}</span>{l.activatedOn && <div>Live from {fmtDay(l.activatedOn)}</div>}
                {l.agreementRef && <div className="muted">{l.agreementRef}</div>}</td>
              <td>{l.startDate ? `${fmtDay(l.startDate)} – ${fmtDay(l.endDate)}` : ''}{l.signedOn && <div className="muted">signed {fmtDay(l.signedOn)}</div>}</td>
              <td>{isManager && l.status === 'proposed' && <button className="link" onClick={() => setSign({ line: l, mode: 'sign', agreementRef: o.signedAgreementRef ?? '', signedOn: new Date().toISOString().slice(0, 10), amount: minorToInput(l.amountMinor) })}>Mark signed</button>}
                {isManager && l.status === 'signed' && l.kind === 'recurring' && !l.activatedOn && <button className="link" onClick={() => setSign({ line: l, mode: 'activate', activatedOn: l.startDate ?? new Date().toISOString().slice(0, 10), reason: '' })}>Activate</button>}
                {isManager && l.status !== 'cancelled' && <button className="link" onClick={() => setSign({ line: l, mode: 'cancel', reason: '' })}> Cancel</button>}</td>
            </tr>
          );
        })}</tbody>
      </table>
      {sign && (
        <div className="card form">
          {sign.mode === 'sign' && <>
            <label>Agreement reference<input value={sign.agreementRef} onChange={(e) => setSign({ ...sign, agreementRef: e.target.value })} /></label>
            <label>Signed on<input type="date" value={sign.signedOn} onChange={(e) => setSign({ ...sign, signedOn: e.target.value })} /></label>
            <label>Contracted amount{sign.line.recurringInterval && ` (${INTERVAL_LABELS[sign.line.recurringInterval]})`}
              <input inputMode="decimal" value={sign.amount} onChange={(e) => setSign({ ...sign, amount: e.target.value })} /></label>
          </>}
          {sign.mode === 'activate' && <label>Activated on (counts toward live ARR from this date)<input type="date" value={sign.activatedOn} onChange={(e) => setSign({ ...sign, activatedOn: e.target.value })} /></label>}
          {(sign.mode !== 'sign') && <label>Reason (required for signed lines)<input value={sign.reason} onChange={(e) => setSign({ ...sign, reason: e.target.value })} /></label>}
          {err && <FieldErrors err={err} />}
          <div className="row">
            <button className="primary" onClick={() => {
              const amountMinor = sign.mode === 'sign' ? parseMoneyToMinor(sign.amount) : undefined;
              if (amountMinor === 'invalid') return setErr(new ApiError(400, 'invalid', 'Enter an amount such as 25000 or 25,000.50'));
              run(() => api(ws(s, `/revenue-lines/${sign.line.id}`), { method: 'PATCH', body: {
              version: sign.line.version,
              ...(sign.mode === 'sign' ? { status: 'signed', agreementRef: sign.agreementRef, signedOn: sign.signedOn, amountMinor } : {}),
              ...(sign.mode === 'activate' ? { activatedOn: sign.activatedOn } : {}),
              ...(sign.mode === 'cancel' ? { status: 'cancelled', activatedOn: null } : {}),
              ...(sign.reason ? { reason: sign.reason } : {}),
            } }));
            }}>Confirm</button>
            <button onClick={() => { setSign(null); setErr(null); }}>Back</button>
          </div>
        </div>
      )}
      {canEdit && !f && <button onClick={() => setF(blank)}>Add revenue line</button>}
      {f && (
        <div className="card form">
          <label>Type<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(KIND_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <label>Description<input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <div className="row">
            <label>Amount (blank = not yet priced)<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
            <label>Currency<select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            {f.kind === 'recurring' && <label>Interval<select value={f.recurringInterval} onChange={(e) => setF({ ...f, recurringInterval: e.target.value })}>
              {Object.entries(INTERVAL_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>}
          </div>
          {f.kind === 'pilot' && pilots.length > 0 && <label>Pilot<select value={f.pilotId} onChange={(e) => setF({ ...f, pilotId: e.target.value })}>
            <option value="">—</option>{pilots.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
          <div className="row"><label>Start<input type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></label>
            <label>End<input type="date" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></label></div>
          <p className="muted small">Lines are added as proposed. A sales manager marks them signed and activates recurring lines.</p>
          {err && <FieldErrors err={err} />}
          <div className="row"><button className="primary" onClick={add}>Add line</button><button onClick={() => { setF(null); setErr(null); }}>Cancel</button></div>
        </div>
      )}
      {!sign && !f && err && <FieldErrors err={err} />}
    </section>
  );
}

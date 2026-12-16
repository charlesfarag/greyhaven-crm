import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, ApiError, STATUS_LABELS } from '../api';
import { useSession, ws } from '../session';

const splitList = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

export function Accounts() {
  const s = useSession();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [owner, setOwner] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ displayName: '', domains: '', icpTags: '', province: '', city: '' });
  const [dupes, setDupes] = useState<any[]>([]);
  const [err, setErr] = useState<ApiError | null>(null);

  useEffect(() => {
    const p = new URLSearchParams();
    if (q) p.set('q', q); if (status) p.set('status', status); if (owner) p.set('owner', owner);
    const t = setTimeout(() => api(ws(s, `/accounts?${p}`)).then((r) => setRows(r.accounts)), 200);
    return () => clearTimeout(t);
  }, [s, q, status, owner]);

  // Live duplicate suggestions while typing; never blocks creation.
  useEffect(() => {
    if (!form.displayName && !form.domains) return setDupes([]);
    const t = setTimeout(() => api(ws(s, '/accounts/duplicate-check'), { method: 'POST', body: { displayName: form.displayName, domains: splitList(form.domains) } })
      .then((r) => setDupes(r.duplicateCandidates)).catch(() => {}), 300);
    return () => clearTimeout(t);
  }, [s, form.displayName, form.domains]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api(ws(s, '/accounts'), { method: 'POST', body: {
        displayName: form.displayName, domains: splitList(form.domains), icpTags: splitList(form.icpTags),
        locations: form.province || form.city ? [{ province: form.province || null, city: form.city || null }] : [],
      } });
      nav(`/accounts/${r.account.id}`);
    } catch (x) { setErr(x as ApiError); }
  };
  const canCreate = !['viewer', 'solutions_engineer'].includes(s.role);

  return (
    <div>
      <div className="row between"><h1>Accounts</h1>{canCreate && <button className="primary" onClick={() => setShowNew(!showNew)}>New account</button>}</div>
      {showNew && (
        <form className="card" onSubmit={create}>
          <label>Company<input required value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></label>
          <label>Website or domains (comma separated)<input value={form.domains} onChange={(e) => setForm({ ...form, domains: e.target.value })} /></label>
          <label>ICP tags (comma separated)<input value={form.icpTags} onChange={(e) => setForm({ ...form, icpTags: e.target.value })} /></label>
          <div className="row">
            <label>Province<input maxLength={2} placeholder="ON" value={form.province} onChange={(e) => setForm({ ...form, province: e.target.value.toUpperCase() })} /></label>
            <label>City<input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></label>
          </div>
          {dupes.length > 0 && (
            <div className="warn">Possible duplicates (subsidiaries can legitimately share a domain):
              <ul>{dupes.map((d) => <li key={d.id}><Link to={`/accounts/${d.id}`}>{d.displayName}</Link> · {d.reason.replace('_', ' ')}</li>)}</ul>
            </div>
          )}
          {err && <FieldErrors err={err} />}
          <button className="primary">Create account</button>
        </form>
      )}
      <div className="row filters">
        <input placeholder="Search name or domain" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(STATUS_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Any owner</option><option value="me">Mine</option><option value="none">Unassigned</option>
        </select>
      </div>
      <table className="dense">
        <thead><tr><th>Company</th><th>Domain</th><th>Status</th><th>ICP</th><th>Provinces</th><th>Owner</th><th>Flags</th></tr></thead>
        <tbody>{rows.map((a) => (
          <tr key={a.id}>
            <td><Link to={`/accounts/${a.id}`}>{a.displayName}</Link></td>
            <td>{a.domains[0] ?? ''}</td>
            <td><span className="pill">{STATUS_LABELS[a.prospectingStatus]}</span></td>
            <td>{a.icpTags.join(', ')}</td>
            <td>{[...new Set(a.locations.map((l: any) => l.province).filter(Boolean))].join(', ')}</td>
            <td>{a.ownerName ?? <span className="muted">Unassigned</span>}</td>
            <td>{a.sizeGuideException && <span className="pill warn">Size exception</span>} {a.fitFlags.join(', ')}</td>
          </tr>
        ))}</tbody>
      </table>
      {!rows.length && <p className="muted">No accounts match.</p>}
    </div>
  );
}

export function FieldErrors({ err }: { err: ApiError }) {
  return (
    <div className="error">{err.message}
      {Array.isArray(err.details) && <ul>{err.details.map((d: any, i: number) => <li key={i}>{d.field}: {d.message}</li>)}</ul>}
    </div>
  );
}

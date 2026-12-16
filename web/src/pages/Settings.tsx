import { useEffect, useState } from 'react';
import { api, ApiError, ROLE_LABELS } from '../api';
import { useSession, ws } from '../session';
import { FieldErrors } from './Accounts';

export function Settings() {
  const s = useSession();
  const [members, setMembers] = useState<any[]>([]);
  const [f, setF] = useState({ email: '', displayName: '', role: 'sales_rep' });
  const [err, setErr] = useState<ApiError | null>(null);
  const load = () => api(ws(s, '/members')).then((r) => setMembers(r.members));
  useEffect(() => { load(); }, []);
  const isAdmin = s.role === 'admin';
  const run = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); await load(); } catch (x) { setErr(x as ApiError); } };

  return (
    <div>
      <h1>Settings</h1>
      <h2>Members</h2>
      {err && <FieldErrors err={err} />}
      <table className="dense">
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th></tr></thead>
        <tbody>{members.map((m) => (
          <tr key={m.id}>
            <td>{m.displayName}</td><td>{m.email}</td>
            <td>{isAdmin ? (
              <select value={m.role} onChange={(e) => run(() => api(ws(s, `/members/${m.id}`), { method: 'PATCH', body: { version: m.version, role: e.target.value } }))}>
                {Object.entries(ROLE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>) : ROLE_LABELS[m.role]}</td>
            <td>{isAdmin ? <button className="link" onClick={() => run(() => api(ws(s, `/members/${m.id}`), { method: 'PATCH', body: { version: m.version, active: !m.active } }))}>
              {m.active ? 'Active · deactivate' : 'Inactive · reactivate'}</button> : (m.active ? 'Active' : 'Inactive')}</td>
          </tr>
        ))}</tbody>
      </table>
      <ProductLines />
      {isAdmin && (
        <form className="card" onSubmit={(e) => { e.preventDefault(); run(() => api(ws(s, '/members'), { method: 'POST', body: f })); }}>
          <h2>Invite a teammate</h2>
          <p className="muted small">They get access when they sign in with this email through the company identity provider.</p>
          <div className="row">
            <input required type="email" placeholder="Work email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
            <input required placeholder="Name" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
            <select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{Object.entries(ROLE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            <button className="primary">Invite</button>
          </div>
        </form>
      )}
    </div>
  );
}

function ProductLines() {
  const s = useSession();
  const [rows, setRows] = useState<any[]>([]);
  const [f, setF] = useState({ key: '', label: '' });
  const [err, setErr] = useState<ApiError | null>(null);
  const load = () => api(ws(s, '/product-lines')).then((r) => setRows(r.productLines));
  useEffect(() => { load(); }, []);
  const isAdmin = s.role === 'admin';
  const run = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); await load(); } catch (x) { setErr(x as ApiError); } };
  return (
    <section>
      <h2>Product and service lines</h2>
      <p className="muted small">Configurable. An opportunity can carry any of these, or none; no line is assumed to include a subscription.</p>
      <ul className="plain">{rows.map((l) => (
        <li key={l.id}>{l.label} <span className="muted small">{l.key}</span> {!l.active && <span className="pill">Inactive</span>}
          {isAdmin && <button className="link small" onClick={() => run(() => api(ws(s, `/product-lines/${l.id}`), { method: 'PATCH', body: { version: l.version, active: !l.active } }))}> {l.active ? 'deactivate' : 'reactivate'}</button>}</li>
      ))}</ul>
      {!rows.length && <p className="muted small">None configured yet.</p>}
      {isAdmin && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); run(() => api(ws(s, '/product-lines'), { method: 'POST', body: f })).then(() => setF({ key: '', label: '' })); }}>
          <input required placeholder="Label, e.g. Managed operations" value={f.label}
            onChange={(e) => setF({ label: e.target.value, key: e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) })} />
          <input required placeholder="key" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} />
          <button>Add line</button>
        </form>
      )}
      {err && <FieldErrors err={err} />}
    </section>
  );
}

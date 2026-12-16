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
      <h1>Settings · Members</h1>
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

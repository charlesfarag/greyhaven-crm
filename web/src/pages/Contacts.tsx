import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useSession, ws } from '../session';
import { FieldErrors } from './Accounts';

export function Contacts() {
  const s = useSession();
  const [params] = useSearchParams();
  const accountId = params.get('accountId') ?? '';
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [f, setF] = useState({ fullName: '', businessEmail: '', title: '', accountId, outreachBasis: '', outreachBasisEvidence: '' });
  const [err, setErr] = useState<ApiError | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const p = new URLSearchParams(); if (q) p.set('q', q); if (accountId) p.set('accountId', accountId);
    api(ws(s, `/contacts?${p}`)).then((r) => setRows(r.contacts));
  }, [s, q, accountId, tick]);
  useEffect(() => { api(ws(s, '/accounts')).then((r) => setAccounts(r.accounts)); }, [s]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault(); setErr(null);
    try {
      await api(ws(s, '/contacts'), { method: 'POST', body: {
        fullName: f.fullName, businessEmail: f.businessEmail || null, title: f.title || null, accountIds: f.accountId ? [f.accountId] : [],
        outreachBasis: f.outreachBasis || null, outreachBasisEvidence: f.outreachBasisEvidence || null,
      } });
      setF({ ...f, fullName: '', businessEmail: '', title: '', outreachBasis: '', outreachBasisEvidence: '' }); setTick(tick + 1);
    } catch (x) { setErr(x as ApiError); }
  };

  const suppress = async (c: any) => {
    const reason = prompt('Suppression reason (e.g. opted out)');
    if (!reason) return;
    try { await api(ws(s, `/contacts/${c.id}`), { method: 'PATCH', body: { version: c.version, suppressed: true, suppressionReason: reason } }); setTick(tick + 1); }
    catch (x) { setErr(x as ApiError); }
  };

  return (
    <div>
      <h1>Contacts</h1>
      {s.role !== 'viewer' && (
        <form className="card" onSubmit={create}>
          <h2>Add a contact you have actually identified</h2>
          <div className="row">
            <input required placeholder="Full name" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} />
            <input type="email" placeholder="Business email" value={f.businessEmail} onChange={(e) => setF({ ...f, businessEmail: e.target.value })} />
            <input placeholder="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
          </div>
          <select required value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
            <option value="">Account…</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}
          </select>
          <div className="row">
            <input placeholder="Outreach basis (e.g. referral, existing relationship)" value={f.outreachBasis} onChange={(e) => setF({ ...f, outreachBasis: e.target.value })} />
            <input placeholder="Evidence for that basis" value={f.outreachBasisEvidence} onChange={(e) => setF({ ...f, outreachBasisEvidence: e.target.value })} />
          </div>
          <p className="muted small">A published email address alone is not an outreach basis.</p>
          {err && <FieldErrors err={err} />}
          <button className="primary">Add contact</button>
        </form>
      )}
      <input placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} />
      <table className="dense">
        <thead><tr><th>Name</th><th>Title</th><th>Email</th><th>Accounts</th><th>Outreach basis</th><th>Owner</th><th></th></tr></thead>
        <tbody>{rows.map((c) => (
          <tr key={c.id}>
            <td>{c.fullName}</td><td>{c.title}</td><td>{c.businessEmail}</td>
            <td>{c.affiliations.map((a: any) => <Link key={a.accountId} to={`/accounts/${a.accountId}`}>{a.displayName} </Link>)}</td>
            <td>{c.suppressed ? <span className="pill warn">Suppressed: {c.suppressionReason}</span> : c.outreachBasis ?? <span className="muted">Not reviewed</span>}</td>
            <td>{c.ownerName}</td>
            <td>{!c.suppressed && s.role !== 'viewer' && <button className="link" onClick={() => suppress(c)}>Suppress</button>}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

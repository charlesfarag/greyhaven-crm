import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Route, Routes } from 'react-router-dom';
import { api, ApiError, ROLE_LABELS } from './api';
import { SessionContext, type Session } from './session';
import { Today } from './pages/Today';
import { Accounts } from './pages/Accounts';
import { AccountDetail } from './pages/AccountDetail';
import { Contacts } from './pages/Contacts';
import { Settings } from './pages/Settings';
import { Pipeline } from './pages/Pipeline';
import { OpportunityDetail } from './pages/OpportunityDetail';
import { Reports } from './pages/Reports';
import './styles.css';

function SignIn() {
  const [email, setEmail] = useState('');
  const [err, setErr] = useState('');
  const devLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    try { await api('/auth/dev-login', { method: 'POST', body: { email } }); location.reload(); }
    catch (x) { setErr((x as Error).message); }
  };
  return (
    <div className="signin">
      <h1>Greyhaven CRM</h1>
      <a className="button primary" href="/auth/login">Sign in with your company account</a>
      {import.meta.env.DEV && (
        <form onSubmit={devLogin} className="dev-login">
          <p className="muted">Local development sign-in (disabled in production)</p>
          <input type="email" required placeholder="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button>Dev sign-in</button>
          {err && <p className="error">{err}</p>}
        </form>
      )}
    </div>
  );
}

function App() {
  const [state, setState] = useState<{ loading: boolean; session: Session | null; noAccess?: string }>({ loading: true, session: null });
  useEffect(() => {
    (async () => {
      try {
        const me = await api('/api/me');
        const m = me.memberships[0];
        if (!m) return setState({ loading: false, session: null, noAccess: me.user.email });
        const members = (await api(`/api/workspaces/${m.workspaceId}/members`)).members;
        setState({ loading: false, session: { user: me.user, workspaceId: m.workspaceId, role: m.role, members } });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setState({ loading: false, session: null });
        else throw e;
      }
    })();
  }, []);
  const logout = async () => { await api('/auth/logout', { method: 'POST', body: {} }); location.href = '/'; };

  if (state.loading) return <p className="pad">Loading…</p>;
  if (state.noAccess) return (
    <div className="signin"><h1>No access yet</h1>
      <p>{state.noAccess} is signed in but is not a member of the Greyhaven workspace. Ask an admin to add you.</p>
      <button onClick={logout}>Sign out</button></div>
  );
  if (!state.session) return <SignIn />;
  const s = state.session;
  return (
    <SessionContext.Provider value={s}>
      <BrowserRouter>
        <header className="top">
          <strong>Greyhaven CRM</strong>
          <nav>
            <NavLink to="/" end>Today</NavLink>
            <NavLink to="/accounts">Accounts</NavLink>
            <NavLink to="/contacts">Contacts</NavLink>
            <NavLink to="/pipeline">Pipeline</NavLink>
            <NavLink to="/reports">Reports</NavLink>
            <NavLink to="/settings">Settings</NavLink>
          </nav>
          <span className="muted">{s.user.displayName} · {ROLE_LABELS[s.role]}</span>
          <button className="link" onClick={logout}>Sign out</button>
        </header>
        <main>
          <Routes>
            <Route path="/" element={<Today />} />
            <Route path="/accounts" element={<Accounts />} />
            <Route path="/accounts/:id" element={<AccountDetail />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/pipeline" element={<Pipeline />} />
            <Route path="/opportunities/:id" element={<OpportunityDetail />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/settings" element={<Settings />} />
          </Routes>
        </main>
      </BrowserRouter>
    </SessionContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);

/**
 * Milestone 1 acceptance gates from the Greyhaven CRM brief:
 *  1. two users see the same saved record
 *  2. a user without membership is denied
 *  3. a permission-limited user is denied an unauthorized write
 *  4. conflicting edits are surfaced, not silently overwritten
 *  5. a completed task is recorded with its actor and time
 * All data below is fictional test data.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db.js';
import { addMember, Client, setup } from './helpers.js';

let db: Db, app: FastifyInstance, ws: string, otherWs: string;
let admin: Client, manager: Client, alice: Client, bob: Client, viewer: Client, engineer: Client, outsider: Client;
const api = (p: string) => `/api/workspaces/${ws}${p}`;

beforeAll(async () => {
  ({ db, app, workspaceId: ws, otherWorkspaceId: otherWs } = await setup());
  admin = await Client.signIn(app, 'admin@test.example', 'Ada Admin');
  manager = await Client.signIn(app, 'manager@test.example', 'Morgan Manager');
  alice = await Client.signIn(app, 'alice@test.example', 'Alice Rep');
  bob = await Client.signIn(app, 'bob@test.example', 'Bob Rep');
  viewer = await Client.signIn(app, 'viewer@test.example', 'Val Viewer');
  engineer = await Client.signIn(app, 'se@test.example', 'Sam Engineer');
  outsider = await Client.signIn(app, 'outsider@test.example', 'Oscar Outsider');
  await addMember(db, ws, admin, 'admin');
  await addMember(db, ws, manager, 'sales_manager');
  await addMember(db, ws, alice, 'sales_rep');
  await addMember(db, ws, bob, 'sales_rep');
  await addMember(db, ws, viewer, 'viewer');
  await addMember(db, ws, engineer, 'solutions_engineer');
  await addMember(db, otherWs, outsider, 'admin'); // admin elsewhere, not a Greyhaven member
});
afterAll(async () => { await app.close(); await db.end(); });

async function createAccount(c: Client, body: Record<string, unknown> = {}) {
  const r = await c.post(api('/accounts'), { displayName: 'Fictional Northern Capital', domains: ['https://www.northern-capital.example/about'], ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().account;
}

describe('1. two users share the same saved record', () => {
  it('a record saved by one user is visible, identical and attributed for another', async () => {
    const created = await createAccount(alice, {
      icpTags: ['family_office'], sizeGuideException: true, sizeNote: 'Below size guide; kept as exception',
      locations: [{ province: 'ON', city: 'Toronto', locationBasis: 'reported_hq' }, { province: 'QC', city: 'Montréal', locationBasis: 'office' }],
    });
    const seenByBob = await bob.get(api(`/accounts/${created.id}`));
    expect(seenByBob.statusCode).toBe(200);
    const body = seenByBob.json();
    expect(body.account).toMatchObject({
      id: created.id, displayName: 'Fictional Northern Capital', ownerUserId: alice.userId,
      domains: ['northern-capital.example'], icpTags: ['family_office'], sizeGuideException: true,
    });
    expect(body.account.locations).toHaveLength(2);

    const log = await bob.post(api(`/accounts/${created.id}/log`), { note: 'Intro call: interested in document intake workflow' });
    expect(log.statusCode, log.body).toBe(201);
    const seenByAlice = (await alice.get(api(`/accounts/${created.id}`))).json();
    expect(seenByAlice.notes[0]).toMatchObject({ body: 'Intro call: interested in document intake workflow', authorUserId: bob.userId, authorName: 'Bob Rep' });

    const list = (await bob.get(api('/accounts?q=northern'))).json();
    expect(list.accounts.map((a: { id: string }) => a.id)).toContain(created.id);
  });
});

describe('2. a user without membership is denied', () => {
  let accountId: string;
  beforeAll(async () => { accountId = (await createAccount(alice, { displayName: 'Fictional Prairie Wealth', domains: ['prairie-wealth.example'] })).id; });

  it('refuses unauthenticated requests', async () => {
    const r = await app.inject({ method: 'GET', url: api(`/accounts/${accountId}`) });
    expect(r.statusCode).toBe(401);
  });

  it('refuses a signed-in user with no Greyhaven membership on read, list, search and write', async () => {
    for (const r of [
      await outsider.get(api(`/accounts/${accountId}`)),
      await outsider.get(api('/accounts')),
      await outsider.get(api('/accounts?q=prairie')),
      await outsider.get(api('/contacts')),
      await outsider.get(api('/today')),
      await outsider.get(api(`/history/account/${accountId}`)),
      await outsider.post(api(`/accounts/${accountId}/log`), { note: 'should not land' }),
    ]) {
      expect(r.statusCode, r.body).toBe(403);
      expect(r.body).not.toContain('Prairie');
    }
  });

  it('does not leak a Greyhaven record through another workspace the user belongs to', async () => {
    const r = await outsider.get(`/api/workspaces/${otherWs}/accounts/${accountId}`);
    expect(r.statusCode).toBe(404);
  });

  it('removes access immediately when a membership is deactivated', async () => {
    const temp = await Client.signIn(app, 'temp@test.example', 'Tina Temp');
    const add = await admin.post(api('/members'), { email: 'temp@test.example', displayName: 'Tina Temp', role: 'sales_rep' });
    expect(add.statusCode, add.body).toBe(201);
    expect((await temp.get(api(`/accounts/${accountId}`))).statusCode).toBe(200);
    const m = add.json().member;
    const off = await admin.patch(api(`/members/${m.id}`), { active: false, version: m.version });
    expect(off.statusCode, off.body).toBe(200);
    expect([401, 403]).toContain((await temp.get(api(`/accounts/${accountId}`))).statusCode);
  });
});

describe('3. a permission-limited user is denied an unauthorized write', () => {
  let account: { id: string; version: number };
  beforeAll(async () => { account = await createAccount(alice, { displayName: 'Fictional Harbour Lending', domains: ['harbour-lending.example'] }); });

  it('viewer cannot edit, note, task or create', async () => {
    expect((await viewer.patch(api(`/accounts/${account.id}`), { version: account.version, prospectingStatus: 'contacted' })).statusCode).toBe(403);
    expect((await viewer.post(api(`/accounts/${account.id}/log`), { note: 'x' })).statusCode).toBe(403);
    expect((await viewer.post(api(`/accounts/${account.id}/tasks`), { title: 'x', dueAt: new Date().toISOString() })).statusCode).toBe(403);
    expect((await viewer.post(api('/accounts'), { displayName: 'Nope' })).statusCode).toBe(403);
    expect((await viewer.post(api('/members'), { email: 'x@test.example', displayName: 'X', role: 'admin' })).statusCode).toBe(403);
  });

  it('a rep cannot edit or reassign an account owned by another rep, and nothing changes', async () => {
    const r = await bob.patch(api(`/accounts/${account.id}`), { version: account.version, prospectingStatus: 'contacted' });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.message).toMatch(/assigned to you/);
    const steal = await bob.patch(api(`/accounts/${account.id}`), { version: account.version, ownerUserId: bob.userId });
    expect(steal.statusCode).toBe(403);
    const after = (await alice.get(api(`/accounts/${account.id}`))).json().account;
    expect(after).toMatchObject({ version: account.version, prospectingStatus: 'research', ownerUserId: alice.userId });
  });

  it('a rep can still add an attributed note to a shared account they do not own', async () => {
    expect((await bob.post(api(`/accounts/${account.id}/log`), { note: 'Met their COO at an event' })).statusCode).toBe(201);
  });

  it('a rep cannot assign tasks to someone else', async () => {
    const r = await bob.post(api(`/accounts/${account.id}/tasks`), { title: 'Call', dueAt: new Date().toISOString(), ownerUserId: alice.userId });
    expect(r.statusCode).toBe(403);
  });

  it('a manager correcting another owner\'s record must give a reason, which is audited', async () => {
    const noReason = await manager.patch(api(`/accounts/${account.id}`), { version: account.version, prospectingStatus: 'nurture' });
    expect(noReason.statusCode).toBe(400);
    const ok = await manager.patch(api(`/accounts/${account.id}`), { version: account.version, prospectingStatus: 'nurture', reason: 'Buyer asked to revisit in Q3' });
    expect(ok.statusCode, ok.body).toBe(200);
    const hist = (await alice.get(api(`/history/account/${account.id}`))).json().events;
    expect(hist.at(-1)).toMatchObject({ action: 'update', actorUserId: manager.userId, reason: 'Buyer asked to revisit in Q3' });
    expect(hist.at(-1).before.prospectingStatus).toBe('research');
    expect(hist.at(-1).after.prospectingStatus).toBe('nurture');
  });

  it('only admins manage membership', async () => {
    expect((await manager.post(api('/members'), { email: 'y@test.example', displayName: 'Y', role: 'admin' })).statusCode).toBe(403);
  });
});

describe('4. conflicting edits are surfaced, not silently overwritten', () => {
  it('a stale save gets 409 with the current record, and the first save survives', async () => {
    const acct = await createAccount(alice, { displayName: 'Fictional Lakeshore Asset Mgmt', domains: ['lakeshore-am.example'] });
    // Alice and the manager both open version 1.
    const first = await alice.patch(api(`/accounts/${acct.id}`), { version: acct.version, workflowHypothesis: 'KYC refresh backlog' });
    expect(first.statusCode).toBe(200);
    const stale = await manager.patch(api(`/accounts/${acct.id}`), { version: acct.version, workflowHypothesis: 'Board pack drafting', reason: 'correction' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: 'version_conflict' });
    expect(stale.json().error.details.current).toMatchObject({ workflowHypothesis: 'KYC refresh backlog', version: acct.version + 1 });
    const now = (await bob.get(api(`/accounts/${acct.id}`))).json().account;
    expect(now.workflowHypothesis).toBe('KYC refresh backlog');
  });

  it('two truly concurrent saves on the same version: exactly one wins', async () => {
    const acct = await createAccount(alice, { displayName: 'Fictional Concurrency Co', domains: ['concurrency.example'] });
    const [a, b] = await Promise.all([
      alice.patch(api(`/accounts/${acct.id}`), { version: acct.version, sizeNote: 'A' }),
      alice.patch(api(`/accounts/${acct.id}`), { version: acct.version, sizeNote: 'B' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  });

  it('task edits are version-checked too', async () => {
    const acct = await createAccount(alice, { displayName: 'Fictional Task Conflict', domains: ['task-conflict.example'] });
    const t = (await alice.post(api(`/accounts/${acct.id}/tasks`), { title: 'Send recap', dueAt: '2027-01-05T15:00:00-05:00' })).json().task;
    expect((await alice.patch(api(`/tasks/${t.id}`), { version: t.version, title: 'Send recap and agenda' })).statusCode).toBe(200);
    expect((await alice.patch(api(`/tasks/${t.id}`), { version: t.version, status: 'completed' })).statusCode).toBe(409);
  });
});

describe('5. a completed task is recorded with its actor and time', () => {
  it('stores completed_by and completed_at, and audits the completion', async () => {
    const acct = await createAccount(alice, { displayName: 'Fictional Maritime Credit', domains: ['maritime-credit.example'] });
    const logged = await alice.post(api(`/accounts/${acct.id}/log`), {
      note: 'Discovery call held; buyer wants a scoping session',
      nextStep: { title: 'Book scoping session', dueAt: '2026-12-18T14:00:00-05:00' },
    });
    expect(logged.statusCode, logged.body).toBe(201);
    const task = logged.json().task;
    expect(task).toMatchObject({ status: 'open', ownerUserId: alice.userId, completedAt: null, completedBy: null });

    const before = Date.now();
    const done = await alice.patch(api(`/tasks/${task.id}`), { version: task.version, status: 'completed' });
    expect(done.statusCode, done.body).toBe(200);
    const t = done.json().task;
    expect(t).toMatchObject({ status: 'completed', completedBy: alice.userId, completedByName: 'Alice Rep' });
    expect(new Date(t.completedAt).getTime()).toBeGreaterThanOrEqual(before - 5000);

    const events = (await manager.get(api(`/history/task/${task.id}`))).json().events;
    expect(events.map((e: { action: string }) => e.action)).toEqual(['create', 'complete']);
    expect(events[1]).toMatchObject({ actorUserId: alice.userId, actorName: 'Alice Rep' });

    const row = await db.query(`SELECT completed_by, completed_at FROM tasks WHERE id = $1`, [task.id]);
    expect(row.rows[0].completed_by).toBe(alice.userId);
    expect(row.rows[0].completed_at).toBeInstanceOf(Date);
  });

  it('another rep cannot complete someone else\'s task', async () => {
    const acct = await createAccount(alice, { displayName: 'Fictional Not Yours', domains: ['not-yours.example'] });
    const t = (await alice.post(api(`/accounts/${acct.id}/tasks`), { title: 'Follow up', dueAt: '2026-12-20T10:00:00Z' })).json().task;
    expect((await bob.patch(api(`/tasks/${t.id}`), { version: t.version, status: 'completed' })).statusCode).toBe(403);
  });
});

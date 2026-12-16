import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db.js';
import { normalizeDomain, normalizeName } from '../src/lib/normalize.js';
import { loadConfig } from '../src/config.js';
import { addMember, Client, setup } from './helpers.js';

describe('normalization', () => {
  it.each([
    ['https://www.Example.ca/about', 'example.ca'],
    ['EXAMPLE.ca.', 'example.ca'],
    ['jane@sub.example.ca', 'sub.example.ca'],
    ['http://www2.example.com:8080/x?y', 'example.com'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['not a domain', null],
    ['localhost', null],
    ['', null],
  ])('normalizeDomain(%s) = %s', (input, out) => expect(normalizeDomain(input)).toBe(out));

  it('folds names for similarity suggestions', () => {
    expect(normalizeName('Gestion Côté & Fils Ltée')).toBe('gestion cote and fils');
    expect(normalizeName('The Example Capital Corp.')).toBe('example capital');
  });
});

describe('config safety', () => {
  it('refuses dev login in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'x', AUTH_DEV_LOGIN: 'true' })).toThrow(/never/);
  });
  it('requires OIDC in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'x' })).toThrow(/OIDC/);
  });
});

describe('foundation rules', () => {
  let db: Db, app: FastifyInstance, ws: string;
  let admin: Client, rep: Client;
  const api = (p: string) => `/api/workspaces/${ws}${p}`;
  beforeAll(async () => {
    ({ db, app, workspaceId: ws } = await setup());
    admin = await Client.signIn(app, 'admin@test.example', 'Ada Admin');
    rep = await Client.signIn(app, 'rep@test.example', 'Riley Rep');
    await addMember(db, ws, admin, 'admin');
    await addMember(db, ws, rep, 'sales_rep');
  });
  afterAll(async () => { await app.close(); await db.end(); });

  it('keeps unknown distinct from zero', async () => {
    const unknown = (await rep.post(api('/accounts'), { displayName: 'Fictional Unknown Size' })).json().account;
    const zero = (await rep.post(api('/accounts'), { displayName: 'Fictional Zero Staff', employeeCountMin: 0, employeeCountMax: 0 })).json().account;
    expect(unknown.employeeCountMin).toBeNull();
    expect(zero.employeeCountMin).toBe(0);
    const cleared = await rep.patch(api(`/accounts/${zero.id}`), { version: zero.version, employeeCountMin: null, employeeCountMax: null });
    expect(cleared.json().account.employeeCountMin).toBeNull();
  });

  it('suggests duplicates by normalized domain and name without blocking or merging', async () => {
    const a = await rep.post(api('/accounts'), { displayName: 'Fictional Shared Group', domains: ['shared-group.example'] });
    const b = await rep.post(api('/accounts'), { displayName: 'Fictional Shared Group — Private Wealth', domains: ['https://www.SHARED-GROUP.example/wealth'] });
    expect(b.statusCode).toBe(201);
    expect(b.json().duplicateCandidates).toEqual([expect.objectContaining({ id: a.json().account.id, reason: 'same_domain' })]);
    const c = await rep.post(api('/accounts/duplicate-check'), { displayName: 'fictional shared group inc.' });
    expect(c.json().duplicateCandidates.map((x: { id: string }) => x.id)).toContain(a.json().account.id);
  });

  it('validates with field-level messages that explain the next action', async () => {
    const r = await rep.post(api('/accounts'), { displayName: '   ', locations: [{ province: 'ZZ' }] });
    expect(r.statusCode).toBe(400);
    const fields = r.json().error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['displayName', 'locations.0.province']));
  });

  it('keeps research evidence with source, date and verification state', async () => {
    const acct = (await rep.post(api('/accounts'), { displayName: 'Fictional Evidence Inc', icpTags: ['wealth_manager'] })).json().account;
    const ev = await rep.post(api(`/accounts/${acct.id}/evidence`), {
      field: 'size', claim: 'About 40 staff per public team page', sourceUrl: 'https://evidence.example/team',
      researchDate: '2026-11-02', originalValue: '35-50',
    });
    expect(ev.statusCode, ev.body).toBe(201);
    expect((await rep.post(api(`/accounts/${acct.id}/evidence`), { field: 'size', claim: 'no source' })).statusCode).toBe(400);
    const detail = (await rep.get(api(`/accounts/${acct.id}`))).json();
    expect(detail.evidence[0]).toMatchObject({ verification: 'unverified', originalValue: '35-50' });
  });

  it('contacts need an account, record outreach basis review, and suppression needs a reason', async () => {
    const acct = (await rep.post(api('/accounts'), { displayName: 'Fictional Contact Host' })).json().account;
    expect((await rep.post(api('/contacts'), { fullName: 'Pat Example', accountIds: [] })).statusCode).toBe(400);
    const c = await rep.post(api('/contacts'), {
      fullName: 'Pat Example', businessEmail: 'pat@contact-host.example', title: 'COO', accountIds: [acct.id],
      outreachBasis: 'Introduced by referral', outreachBasisEvidence: 'Email intro from a mutual contact',
    });
    expect(c.statusCode, c.body).toBe(201);
    const contact = c.json().contact;
    expect(contact.outreachBasisReviewedByName).toBe('Riley Rep');
    expect(contact.affiliations).toEqual([expect.objectContaining({ accountId: acct.id })]);
    expect((await rep.patch(api(`/contacts/${contact.id}`), { version: contact.version, suppressed: true })).statusCode).toBe(400);
    const s = await rep.patch(api(`/contacts/${contact.id}`), { version: contact.version, suppressed: true, suppressionReason: 'Opted out by email' });
    expect(s.json().contact).toMatchObject({ suppressed: true, suppressionReason: 'Opted out by email' });
  });

  it('notes and audit events are append-only at the database level', async () => {
    const acct = (await rep.post(api('/accounts'), { displayName: 'Fictional Append Only' })).json().account;
    expect((await rep.post(api(`/accounts/${acct.id}/log`), { note: 'Original note' })).statusCode).toBe(201);
    await expect(db.query(`UPDATE audit_events SET reason = 'tamper'`)).rejects.toThrow(/append-only/);
    await expect(db.query(`UPDATE notes SET body = 'tamper'`)).rejects.toThrow(/append-only/);
    await expect(db.query(`DELETE FROM notes`)).rejects.toThrow(/append-only/);
  });

  it('refuses cross-origin and non-JSON writes', async () => {
    const r = await app.inject({ method: 'POST', url: api('/accounts'), headers: { cookie: rep.cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, payload: { displayName: 'x' } });
    expect(r.statusCode).toBe(403);
    const f = await app.inject({ method: 'POST', url: api('/accounts'), headers: { cookie: rep.cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'displayName=x' });
    expect(f.statusCode).toBe(415);
  });

  it('keeps at least one active admin', async () => {
    const members = (await admin.get(api('/members'))).json().members;
    const me = members.find((m: { userId: string }) => m.userId === admin.userId);
    const r = await admin.patch(api(`/members/${me.id}`), { version: me.version, role: 'viewer' });
    expect(r.statusCode).toBe(400);
  });

  it('Today lists overdue and due tasks and accounts missing a next step', async () => {
    const acct = (await rep.post(api('/accounts'), { displayName: 'Fictional Today Co', prospectingStatus: 'contacted' })).json().account;
    let today = (await rep.get(api('/today?tz=America/Toronto'))).json();
    expect(today.accountsWithoutNextStep.map((a: { id: string }) => a.id)).toContain(acct.id);
    await rep.post(api(`/accounts/${acct.id}/tasks`), { title: 'Overdue follow-up', dueAt: new Date(Date.now() - 3600e3).toISOString() });
    today = (await rep.get(api('/today?tz=America/Toronto'))).json();
    expect(today.overdue.map((t: { title: string }) => t.title)).toContain('Overdue follow-up');
    expect(today.accountsWithoutNextStep.map((a: { id: string }) => a.id)).not.toContain(acct.id);
  });
});

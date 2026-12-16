/** Real OIDC Authorization Code + PKCE flow against a local mock identity provider. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OAuth2Server } from 'oauth2-mock-server';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { freshDb, testConfig } from './helpers.js';

let idp: OAuth2Server, db: Db, app: FastifyInstance, ws: string;
let current = { email: '', verified: true };
const REDIRECT = 'http://localhost:3000/auth/callback';

beforeAll(async () => {
  idp = new OAuth2Server();
  await idp.issuer.keys.generate('RS256');
  await idp.start(0, 'localhost');
  idp.service.on('beforeTokenSigning', (token) => {
    token.payload.sub = `idp|${current.email}`;
    token.payload.email = current.email;
    token.payload.email_verified = current.verified;
    token.payload.name = 'OIDC Person';
  });
  db = await freshDb();
  app = await buildApp(db, testConfig({
    devLogin: false,
    oidc: { issuer: idp.issuer.url!, clientId: 'crm', clientSecret: 'test-secret', redirectUri: REDIRECT },
  }));
  ws = (await db.query(`INSERT INTO workspaces (name) VALUES ('Greyhaven') RETURNING id`)).rows[0].id;
});
afterAll(async () => { await app.close(); await db.end(); await idp.stop(); });

async function signInVia(email: string, verified = true) {
  current = { email, verified };
  const login = await app.inject({ method: 'GET', url: '/auth/login' });
  expect(login.statusCode).toBe(302);
  const flowCookie = String(login.headers['set-cookie']).split(';')[0]!;
  const authorize = await fetch(login.headers.location as string, { redirect: 'manual' });
  const back = new URL(authorize.headers.get('location')!);
  expect(back.searchParams.get('code')).toBeTruthy();
  return app.inject({ method: 'GET', url: `/auth/callback${back.search}`, headers: { cookie: flowCookie } });
}

describe('OIDC sign-in', () => {
  it('dev login is not exposed when disabled', async () => {
    const r = await app.inject({ method: 'POST', url: '/auth/dev-login', headers: { 'content-type': 'application/json' }, payload: { email: 'a@b.example' } });
    expect(r.statusCode).toBe(404);
  });

  it('signs in an invited member, who then has access; an uninvited person gets none', async () => {
    const inviteUser = await db.query(`INSERT INTO users (email, display_name) VALUES ('invited@test.example','Invited') RETURNING id`);
    await db.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,'sales_rep')`, [ws, inviteUser.rows[0].id]);

    const cb = await signInVia('invited@test.example');
    expect(cb.statusCode, cb.body).toBe(302);
    const session = String(cb.headers['set-cookie']).match(/ghcrm_session=[^;]+/)![0];
    expect(String(cb.headers['set-cookie'])).toMatch(/HttpOnly/i);
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: session } })).json();
    expect(me.user.id).toBe(inviteUser.rows[0].id);
    expect(me.memberships).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: `/api/workspaces/${ws}/accounts`, headers: { cookie: session } })).statusCode).toBe(200);

    const stranger = await signInVia('stranger@test.example');
    const s2 = String(stranger.headers['set-cookie']).match(/ghcrm_session=[^;]+/)![0];
    expect((await app.inject({ method: 'GET', url: `/api/workspaces/${ws}/accounts`, headers: { cookie: s2 } })).statusCode).toBe(403);
  });

  it('rejects an identity whose email the provider has not verified', async () => {
    const r = await signInVia('unverified@test.example', false);
    expect(r.statusCode).toBe(403);
    const users = await db.query(`SELECT 1 FROM users WHERE email = 'unverified@test.example'`);
    expect(users.rowCount).toBe(0);
  });

  it('rejects a callback without the signed flow cookie (state/PKCE)', async () => {
    const r = await app.inject({ method: 'GET', url: '/auth/callback?code=abc&state=xyz' });
    expect(r.statusCode).toBe(400);
  });
});

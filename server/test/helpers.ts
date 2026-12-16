import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createPool, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/crm_test';

export async function freshDb(): Promise<Db> {
  const db = createPool(TEST_DB);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  return db;
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return { ...loadConfig({ NODE_ENV: 'test', DATABASE_URL: TEST_DB, AUTH_DEV_LOGIN: 'true' }), ...overrides };
}

export async function setup() {
  const db = await freshDb();
  const app = await buildApp(db, testConfig());
  const ws = await db.query<{ id: string }>(`INSERT INTO workspaces (name) VALUES ('Greyhaven') RETURNING id`);
  const other = await db.query<{ id: string }>(`INSERT INTO workspaces (name) VALUES ('Other workspace') RETURNING id`);
  return { db, app, workspaceId: ws.rows[0]!.id, otherWorkspaceId: other.rows[0]!.id };
}

export class Client {
  cookie = '';
  userId = '';
  constructor(private app: FastifyInstance, public email: string) {}

  static async signIn(app: FastifyInstance, email: string, name = email.split('@')[0]) {
    const c = new Client(app, email);
    const r = await app.inject({ method: 'POST', url: '/auth/dev-login', payload: { email, name } });
    if (r.statusCode !== 200) throw new Error(`login failed: ${r.body}`);
    const set = r.headers['set-cookie'];
    c.cookie = (Array.isArray(set) ? set[0]! : set!).split(';')[0]!;
    const me = await c.get('/api/me');
    c.userId = me.json().user.id;
    return c;
  }

  req(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<LightMyRequestResponse> {
    return this.app.inject({
      method, url, headers: { cookie: this.cookie, ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  }
  get(url: string) { return this.req('GET', url); }
  post(url: string, body: unknown = {}) { return this.req('POST', url, body); }
  patch(url: string, body: unknown) { return this.req('PATCH', url, body); }
  del(url: string) { return this.req('DELETE', url, {}); }
}

export async function addMember(db: Db, workspaceId: string, c: Client, role: string) {
  await db.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3)`, [workspaceId, c.userId, role]);
}

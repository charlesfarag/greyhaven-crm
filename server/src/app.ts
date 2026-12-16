import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { HttpError } from './lib/errors.js';
import { createSession, destroySession, SESSION_COOKIE, upsertUserFromIdentity } from './auth/sessions.js';
import { registerOidc } from './auth/oidc.js';
import { registerAccountRoutes } from './modules/accounts.js';
import { registerContactRoutes } from './modules/contacts.js';
import { registerActivityRoutes } from './modules/activity.js';
import { registerMemberRoutes } from './modules/members.js';
import { registerOpportunityRoutes } from './modules/opportunities.js';
import { registerCommercialRoutes } from './modules/commercial.js';
import { registerReportRoutes } from './modules/reports.js';
import { parse } from './lib/validate.js';

export async function buildApp(db: Db, config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: config.nodeEnv === 'test' ? false : { redact: ['req.headers.cookie'] } });
  await app.register(cookie, { secret: process.env.COOKIE_SECRET ?? randomBytes(32).toString('hex') });
  const sessionCookie = {
    path: '/', httpOnly: true, sameSite: 'lax' as const, secure: config.nodeEnv === 'production',
  };

  // CSRF defence for cookie sessions: mutating API calls must be JSON from our own origin.
  app.addHook('onRequest', async (req) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.url.startsWith('/api/')) return;
    const origin = req.headers.origin;
    if (origin && origin !== config.appOrigin) throw new HttpError(403, 'bad_origin', 'Cross-origin request refused');
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      throw new HttpError(415, 'json_required', 'Send JSON');
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { validation?: unknown; statusCode?: number; message?: string };
    if (e.validation || (e.statusCode && e.statusCode < 500)) {
      return reply.code(e.statusCode ?? 400).send({ error: { code: 'invalid_request', message: e.message } });
    }
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'internal', message: 'Something went wrong' } });
  });

  app.get('/healthz', async () => {
    await db.query('SELECT 1');
    return { ok: true };
  });

  await registerOidc(app, db, config, sessionCookie);

  if (config.devLogin) {
    // Local development and automated tests only. Refused in production by loadConfig().
    app.post('/auth/dev-login', async (req, reply) => {
      const body = parse(z.object({ email: z.email(), name: z.string().optional() }), req.body);
      const userId = await upsertUserFromIdentity(db, {
        issuer: 'dev-login', subject: body.email.toLowerCase(), email: body.email, emailVerified: true, name: body.name,
      });
      const token = await createSession(db, userId, config.sessionTtlHours);
      reply.setCookie(SESSION_COOKIE, token, { ...sessionCookie, maxAge: config.sessionTtlHours * 3600 });
      return { ok: true };
    });
  }

  app.post('/auth/logout', async (req, reply) => {
    await destroySession(db, req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  registerMemberRoutes(app, db);
  registerAccountRoutes(app, db);
  registerContactRoutes(app, db);
  registerActivityRoutes(app, db);
  registerOpportunityRoutes(app, db);
  registerCommercialRoutes(app, db);
  registerReportRoutes(app, db);
  return app;
}

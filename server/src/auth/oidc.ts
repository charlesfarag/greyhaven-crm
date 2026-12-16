import * as client from 'openid-client';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { createSession, SESSION_COOKIE, upsertUserFromIdentity } from './sessions.js';

const FLOW_COOKIE = 'ghcrm_oidc';

/**
 * Sign-in through the team's existing identity provider (Google Workspace, Microsoft Entra,
 * Okta, Auth0, Keycloak...) using the maintained openid-client library: Authorization Code + PKCE.
 */
export async function registerOidc(app: FastifyInstance, db: Db, config: Config, sessionCookie: object) {
  const oidc = config.oidc;
  if (!oidc) return;
  const options = config.nodeEnv === 'test' ? { execute: [client.allowInsecureRequests] } : undefined;
  const server = await client.discovery(new URL(oidc.issuer), oidc.clientId, oidc.clientSecret, undefined, options);

  app.get('/auth/login', async (_req, reply) => {
    const verifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(server, {
      redirect_uri: oidc.redirectUri,
      scope: 'openid email profile',
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    reply.setCookie(FLOW_COOKIE, JSON.stringify({ verifier, state, nonce }), {
      ...sessionCookie,
      maxAge: 600,
      signed: true,
    });
    return reply.redirect(url.href);
  });

  app.get('/auth/callback', async (req, reply) => {
    const raw = req.cookies[FLOW_COOKIE];
    const unsigned = raw ? req.unsignCookie(raw) : null;
    if (!unsigned?.valid || !unsigned.value) return reply.code(400).send({ error: 'Sign-in expired. Try again.' });
    const flow = JSON.parse(unsigned.value) as { verifier: string; state: string; nonce: string };
    reply.clearCookie(FLOW_COOKIE, { path: '/' });
    const currentUrl = new URL(req.url, oidc.redirectUri);
    const tokens = await client.authorizationCodeGrant(server, currentUrl, {
      pkceCodeVerifier: flow.verifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
    });
    const claims = tokens.claims();
    if (!claims || typeof claims.email !== 'string') return reply.code(400).send({ error: 'No email claim' });
    const userId = await upsertUserFromIdentity(db, {
      issuer: claims.iss,
      subject: claims.sub,
      email: claims.email,
      emailVerified: claims.email_verified === true,
      name: typeof claims.name === 'string' ? claims.name : null,
    });
    const token = await createSession(db, userId, config.sessionTtlHours);
    reply.setCookie(SESSION_COOKIE, token, { ...sessionCookie, maxAge: config.sessionTtlHours * 3600 });
    return reply.redirect(config.appOrigin);
  });
}

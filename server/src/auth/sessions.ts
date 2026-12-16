import { createHash, randomBytes } from 'node:crypto';
import type { Queryable } from '../db.js';
import { forbidden } from '../lib/errors.js';

export const SESSION_COOKIE = 'ghcrm_session';

const hash = (token: string) => createHash('sha256').update(token).digest();

export async function createSession(q: Queryable, userId: string, ttlHours: number): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await q.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [hash(token), userId, ttlHours],
  );
  return token;
}

export async function resolveSession(q: Queryable, token: string | undefined): Promise<{ userId: string } | null> {
  if (!token) return null;
  const r = await q.query<{ user_id: string }>(
    `SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()`,
    [hash(token)],
  );
  return r.rows[0] ? { userId: r.rows[0].user_id } : null;
}

export async function destroySession(q: Queryable, token: string | undefined): Promise<void> {
  if (token) await q.query(`DELETE FROM sessions WHERE token_hash = $1`, [hash(token)]);
}

/**
 * Find or create the local user for an identity asserted by the identity provider.
 * Creating a user grants nothing: access requires an active workspace membership,
 * which only an admin can create.
 */
export async function upsertUserFromIdentity(
  q: Queryable,
  id: { issuer: string; subject: string; email: string; emailVerified: boolean; name?: string | null },
): Promise<string> {
  const existing = await q.query<{ user_id: string }>(
    `SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2`,
    [id.issuer, id.subject],
  );
  if (existing.rows[0]) return existing.rows[0].user_id;
  if (!id.emailVerified) throw forbidden('Your identity provider has not verified this email address');
  // Link to a pre-provisioned (invited) user with the same verified email, or create one.
  const user = await q.query<{ id: string }>(
    `INSERT INTO users (email, display_name) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
    [id.email, id.name?.trim() || id.email],
  );
  const userId = user.rows[0]!.id;
  await q.query(`INSERT INTO user_identities (user_id, issuer, subject) VALUES ($1,$2,$3)`, [
    userId,
    id.issuer,
    id.subject,
  ]);
  return userId;
}

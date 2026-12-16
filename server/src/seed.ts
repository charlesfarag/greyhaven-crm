/**
 * Bootstraps the single Greyhaven workspace and its first admin. Creates no prospects or contacts.
 * Usage: DATABASE_URL=... tsx src/seed.ts "Greyhaven" admin@example.com "Admin Name"
 */
import { createPool, withTx } from './db.js';

const [name, email, displayName] = process.argv.slice(2);
if (!name || !email || !displayName) {
  console.error('Usage: tsx src/seed.ts <workspace name> <admin email> <admin display name>');
  process.exit(1);
}
const db = createPool(process.env.DATABASE_URL!);
await withTx(db, async (tx) => {
  const w = await tx.query<{ id: string }>(`INSERT INTO workspaces (name) VALUES ($1) RETURNING id`, [name]);
  const u = await tx.query<{ id: string }>(
    `INSERT INTO users (email, display_name) VALUES ($1,$2) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
    [email, displayName],
  );
  await tx.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,'admin')`, [w.rows[0]!.id, u.rows[0]!.id]);
  console.log(`Workspace ${w.rows[0]!.id} created with admin ${email}`);
});
await db.end();

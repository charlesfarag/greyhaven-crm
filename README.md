# Greyhaven CRM

Internal sales CRM for Greyhaven. **Milestone 1: shared foundation.** Built from the
"Greyhaven CRM — design and build brief" (16 Dec 2026). The interactive prototype is a visual
reference only; none of its browser-local state or sample data is used here.

## Stack

Modular monolith: one Node/TypeScript API (Fastify) + one React app (Vite) + PostgreSQL.

```
server/
  migrations/      plain SQL, applied in order, tracked in schema_migrations
  src/auth/        OIDC sign-in (openid-client, Authorization Code + PKCE), DB-backed sessions
  src/authz/       role policy (pure functions) + membership check used by every route
  src/modules/     accounts, contacts, activity (notes, tasks, Today, history), members
  test/            acceptance + foundation + OIDC tests against a real Postgres
web/               React UI: Today, Accounts, Account record, Contacts, Settings (members)
```

## Run locally

```bash
npm install
createdb crm && createdb crm_test
cp .env.example .env              # fill in values; export them in your shell
npm run migrate
npx -w server tsx src/seed.ts "Greyhaven" you@greyhaven.example "Your Name"   # workspace + first admin
npm run dev:server                # API on :3000
npm run dev:web                   # UI on :5173 (proxies /api and /auth)
npm test                          # needs TEST_DATABASE_URL or local crm_test
```

The seed script creates only the workspace and first admin. It creates no prospects or contacts.

## Security model

- **No passwords.** Sign-in is delegated to the company identity provider over OIDC. The provider
  must assert a verified email. Signing in creates a user but grants nothing; access requires an
  active workspace membership that an admin creates (invite by email).
- **Server-side authorization on every route.** `requireMember()` resolves the caller's active
  membership for the workspace in the URL; `can.*` decides the action. The UI hides buttons for
  convenience only.
- Session cookie: random 256-bit token, stored hashed (SHA-256), `HttpOnly`, `SameSite=Lax`,
  `Secure` in production. Deactivating a member deletes their sessions.
- CSRF: mutating `/api` calls must be JSON and, when an `Origin` header is present, from `APP_ORIGIN`.
- `AUTH_DEV_LOGIN` exists for local work and tests; startup fails if it is set in production, and
  production refuses to start without OIDC settings.

### Roles (milestone 1)

| Action | Admin | Sales manager | Sales rep | Solutions engineer | Viewer |
|---|---|---|---|---|---|
| Read shared accounts, contacts, notes, tasks | ✓ | ✓ | ✓ | ✓ | ✓ |
| Create account | ✓ | ✓ | ✓ (owned by self) | – | – |
| Create contact | ✓ | ✓ | ✓ | ✓ | – |
| Edit account/contact | ✓ | ✓ (reason required if owned by someone else) | own records only | – | – |
| Reassign owner | ✓ | ✓ | claim unowned only | – | – |
| Add note / research evidence | ✓ | ✓ | ✓ | ✓ | – |
| Create / update tasks | any | any | own only | own only | – |
| Mark evidence verified | ✓ | ✓ | own accounts | – | – |
| Archive / restore | ✓ | ✓ | – | – | – |
| Suppress a contact (opt-out) | ✓ | ✓ | ✓ | ✓ | – |
| Manage membership | ✓ | – | – | – | – |
| View change history | ✓ | ✓ | ✓ | ✓ | – |

## Data rules implemented

- Stable UUIDs; every business row has an explicit `workspace_id`.
- Account **prospecting status** (Research → Ready to contact → Contacted → Engaged, plus Nurture /
  Disqualified) is separate from opportunity stage (opportunities arrive in milestone 2).
- Accounts: multiple normalized domains, multiple office locations with a **location basis**
  (verified HQ, reported HQ, office, branch, unverified), ICP tags, fit flags, size-guide
  exception + note, nullable staff counts (**unknown is NULL, never 0**), preserved external ID,
  parent account.
- **Duplicate suggestions** by normalized domain and normalized name, shown for review. Never a
  unique constraint and never an automatic merge, because subsidiaries can share a domain.
- Research evidence: field, claim, source URL/file, research date, verified/unverified, original value.
- Contacts link to one or more accounts; outreach basis is recorded with reviewer and time;
  suppression requires a reason. A published address is not treated as an outreach basis.
- Notes are append-only (DB trigger). Notes + an optional dated next step save in one transaction.
- **Optimistic concurrency**: every edit sends `version`; a stale save returns `409` with the
  current record instead of overwriting. Row locks make concurrent saves deterministic.
- **Audit**: attributed before/after snapshots for every material change, with a reason for
  manager corrections. `audit_events` is append-only (DB trigger).

## Milestone 1 acceptance evidence

`server/test/milestone1.acceptance.test.ts` (run `npm test`):

1. Two users see the same saved record, including another user's attributed note.
2. Unauthenticated → 401; signed-in non-member → 403 on read, list, search, Today, history and
   write; no cross-workspace leak; deactivated member loses access immediately.
3. Viewer denied every write; rep denied editing/reassigning another rep's account (record
   unchanged); manager correction requires a reason, which is audited.
4. Stale edit → 409 with current values and the first save survives; two simultaneous saves on the
   same version → exactly one 200 and one 409; tasks are version-checked too.
5. Completing a task stores `completed_by` and `completed_at`; history shows `create`, `complete`
   with the actor.

`server/test/oidc.test.ts` runs the real OIDC code path against a local mock identity provider.

## Known limitations (milestone 1)

- Not deployed. Hosting, backups, restore drill and monitoring are milestone 3 work and a CTO decision.
- No opportunities, pilots, revenue lines or reports (milestone 2). No CSV import (milestone 3).
- No ownership-change *request* workflow yet; reps ask a manager, who reassigns.
- Contacts have no per-opportunity buying roles yet (needs opportunities).
- Research evidence and notes cannot be edited (by design for notes); evidence verification
  status changes are not yet exposed.
- No rate limiting, and no account merge tool.
- Single-workspace UI (the API supports explicit workspace keys).
- Tested with Node 22 and PostgreSQL 16.

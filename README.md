# Greyhaven CRM

Internal sales CRM for Greyhaven. **Milestones 1 (shared foundation) and 2 (sales workflow).** Built from the
"Greyhaven CRM — design and build brief" (16 Dec 2026). The interactive prototype is a visual
reference only; none of its browser-local state or sample data is used here.

## Stack

Modular monolith: one Node/TypeScript API (Fastify) + one React app (Vite) + PostgreSQL.

```
server/
  migrations/      plain SQL, applied in order, tracked in schema_migrations
  src/auth/        OIDC sign-in (openid-client, Authorization Code + PKCE), DB-backed sessions
  src/authz/       role policy (pure functions) + membership check used by every route
  src/domain/      pipeline.ts: stage gates, pilot rules, money helpers. Dependency-free; the UI imports it too
  src/modules/     accounts, contacts, activity (notes, tasks, Today, history), members,
                   opportunities, commercial (pilots, revenue lines), reports
  test/            acceptance (M1, M2) + foundation + OIDC tests against a real Postgres
web/               React UI: Today, Accounts, Account record, Contacts, Pipeline (board/list),
                   Opportunity record, Reports, Settings (members, product lines)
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

## Milestone 2: sales workflow

### Opportunities and stage gates

An account is a company worth researching; an opportunity is created from an account after a real buyer
conversation and always starts in **Discovery**. Prospecting status stays on the account.

Stage rules live in `server/src/domain/pipeline.ts` (`missingForStage`). The API calls it on create, on every
stage change and on every edit; the web app imports the **same file** (Vite alias `@domain`) to explain what is
missing before it sends a board move. The server is still the authority: a refused move returns `422
stage_requirements` with the same `{ field, message }` list, and nothing is saved.

| Stage | Evidence required (cumulative for open stages) |
|---|---|
| Discovery | Account, workflow hypothesis, owner, an open dated next step on the opportunity |
| Solution fit | + business owner in the buying committee, confirmed problem, buying path |
| Proposal | + engineer-reviewed feasibility (feasible / feasible with conditions), scope, target decision date |
| Contracting | + proposal/version under review |
| Closed won | Account, owner, signed agreement reference, at least one signed revenue line |
| Closed lost | Loss reason (revisit date optional) |

- An edit that keeps the stage may not *remove* evidence the stage relies on (clearing the buying path, unlinking
  the business owner, cancelling the only signed line of a won deal). Gaps that appear through normal work, such
  as completing the next step, do not block unrelated edits; Today lists those deals instead.
- Reopening a closed opportunity is a manager correction with a required reason. Stage changes are audited.
- Contacts get **per-opportunity buying roles** (business owner, economic buyer, champion, security reviewer…).
- Follow-on purchases link to their parent (`parentOpportunityId`), e.g. a subscription after a pilot-only sale.

### Pilots

Linked to an opportunity, never a stage. Status: proposed → contracted → running → passed/failed (or cancelled).
Contracted or later needs a sponsor (an account contact), scope, baseline, success metric, acceptance criteria and
a decision date; passed/failed also needs the actual results. Same shared-rule pattern (`missingForPilotStatus`).

### Money and revenue lines

- Integer minor units (cents) with a currency code (USD or CAD); `NULL` means unknown/unpriced and is never 0.
  `int8` is parsed to a JS number with a safe-integer check; amounts are capped by CHECK constraints.
- Opportunity `expectedArrMinor` + `valueBasis` (estimate / buyer-confirmed / priced proposal) travel together:
  a value must say what it is; clearing a value clears its basis. 0 is a real value (e.g. pilot-only sale).
- Revenue lines are separate rows by kind: `pilot`, `project` (one-time), `recurring` (with month/quarter/year
  interval), `pass_through`. Only recurring lines can be annualized or activated; the database refuses an
  activated pilot fee. Amounts are net of tax.
- Reps propose lines. **Signing, activating or changing a signed line is a manager action**, and changes to a
  signed line need a reason.

### Reports (`GET /reports/summary?asOf=&from=`)

Per currency, never summed across USD and CAD:

| Metric | Definition implemented |
|---|---|
| Qualified ARR pipeline | Sum of expected ARR on open opportunities at Solution fit, Proposal, Contracting; with priced count, **unpriced count** and the estimated share |
| Signed recurring bookings | Annualized signed recurring lines signed by the as-of date and not ended, including future starts |
| Live ARR | Annualized signed recurring lines activated on or before the as-of date and within start/end dates |
| One-time bookings | Signed pilot and project fees with a signing date in the period (default: year to date). Never ARR |
| Pass-through | Separate; neither ARR nor services bookings |
| By stage | Count, unpriced, known value, average and oldest days in stage, deals with no next step |
| Outcomes | Won / lost in the period, win rate, won with no recurring line |

ARR comes only from recurring revenue lines, each counted once, so a pilot, its parent opportunity and a later
subscription cannot be added together. Weighted pipeline is deliberately absent.

### Roles (milestone 2 additions)

| Action | Admin | Sales manager | Sales rep | Solutions engineer | Viewer |
|---|---|---|---|---|---|
| Read opportunities, pilots, revenue lines, reports | ✓ | ✓ | ✓ | ✓ | ✓ |
| Create opportunity | ✓ | ✓ | ✓ (owned by self) | – | – |
| Edit commercial fields, move stage, buying committee | ✓ | ✓ (reason if owned by someone else) | own only | – | – |
| Edit technical review fields | ✓ | ✓ | own only | if assigned | – |
| Record a feasibility verdict | ✓ | – | – (can request) | if assigned | – |
| Create / edit pilots and results | ✓ | ✓ | own only | if assigned | – |
| Propose revenue lines | ✓ | ✓ | own only | – | – |
| Sign, activate or change signed revenue lines | ✓ | ✓ | – | – | – |
| Reopen a closed opportunity | ✓ (reason) | ✓ (reason) | – | – | – |
| Configure product/service lines | ✓ | – | – | – | – |

### Milestone 2 acceptance evidence

`server/test/milestone2.acceptance.test.ts` (13 tests; 53 in the suite):

1. **Same stage rules in API and UI:** the test computes `missingForStage` from the facts the API returns (as the
   UI does) and asserts the API's 422 details are identical; the refused record is unchanged; skipping stages is
   judged cumulatively; evidence-removing edits and unlinking the business owner are refused; closed-lost needs a
   reason; reopening needs a manager and a reason; only the assigned engineer records feasibility.
2. **Pilot fees never affect ARR:** a signed 25,000 pilot fee moves one-time bookings by exactly 25,000 while live
   ARR and signed recurring bookings do not move and the 120,000 recurring opportunity stays open in the pipeline; a
   pilot fee cannot be activated or made recurring; recurring lines count in signed bookings before they start and
   in live ARR only once activated and in effect; CAD never leaks into USD; a pilot-only sale closes won with zero
   ARR and its follow-on subscription is counted once.
3. **Unpriced ≠ zero:** an unpriced Solution-fit deal increments the unpriced count without adding value, a
   zero-value deal counts as priced, a value without a basis is refused, clearing a value returns it to unpriced,
   and a signed line without an amount is refused.

Also checked by hand in a browser against a local database with fictional records: create an opportunity from an
account, a refused board move listing the missing evidence, live "with these changes…" gate preview while editing,
signing a pilot fee, and the Reports page showing it as one-time bookings with live ARR unchanged.

## Known limitations (milestone 2)

- No CTO review of milestone 1 yet; milestone 2 was started on request before that review.
- Reports are current-state for pipeline (no historical pipeline snapshots); the as-of date applies to bookings
  and live ARR. Live ARR uses dates only, not a finance-approved activation policy; confirm that policy.
- No exchange-rate conversion (by design until a dated policy exists). Only USD and CAD are accepted.
- Nothing stops a person entering the same contract as two recurring lines on two opportunities; ARR counts
  each line once, but duplicate entry is a human-review issue.
- Opportunity archiving, document attachments, saved filters, CSV import and export are milestone 3.
- Board drag-and-drop uses HTML5 drag events; each card also has a "Move to…" menu for keyboard and touch.
- The UI has no automated browser tests yet; the rules it shows come from the tested shared module.

## Known limitations (milestone 1)

- Not deployed. Hosting, backups, restore drill and monitoring are milestone 3 work and a CTO decision.
- No CSV import (milestone 3).
- No ownership-change *request* workflow yet; reps ask a manager, who reassigns.
- Research evidence and notes cannot be edited (by design for notes); evidence verification
  status changes are not yet exposed.
- No rate limiting, and no account merge tool.
- Single-workspace UI (the API supports explicit workspace keys).
- Tested with Node 22 and PostgreSQL 16.

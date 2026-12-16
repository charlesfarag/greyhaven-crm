-- Milestone 2: sales workflow.
-- Opportunities, per-deal buying roles, pilots, separate revenue lines and configurable product lines.
-- Money is integer minor units (cents) with a currency code. NULL means unknown/unpriced and is never 0.

-- Configurable product/service lines. Created by an admin; never assumed for every deal.
CREATE TABLE product_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id),
  key           text NOT NULL CHECK (key ~ '^[a-z0-9_]{1,60}$'),
  label         text NOT NULL CHECK (length(trim(label)) > 0),
  active        boolean NOT NULL DEFAULT true,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key)
);

CREATE TYPE opportunity_stage AS ENUM
  ('discovery', 'solution_fit', 'proposal', 'contracting', 'closed_won', 'closed_lost');
CREATE TYPE value_basis AS ENUM ('estimate', 'buyer_confirmed', 'priced_proposal');
CREATE TYPE cost_basis AS ENUM ('buyer_reported', 'greyhaven_estimate', 'mixed', 'unknown');
CREATE TYPE feasibility_status AS ENUM ('not_requested', 'requested', 'feasible', 'feasible_with_conditions', 'not_feasible');

CREATE TABLE opportunities (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id            uuid NOT NULL REFERENCES workspaces(id),
  account_id              uuid NOT NULL REFERENCES accounts(id),
  parent_opportunity_id   uuid REFERENCES opportunities(id),   -- e.g. a subscription that follows a pilot-only sale
  name                    text NOT NULL CHECK (length(trim(name)) > 0),
  workflow                text,          -- the business workflow being improved
  owner_user_id           uuid REFERENCES users(id),
  solutions_engineer_user_id uuid REFERENCES users(id),
  stage                   opportunity_stage NOT NULL DEFAULT 'discovery',
  stage_entered_at        timestamptz NOT NULL DEFAULT now(),
  product_lines           text[] NOT NULL DEFAULT '{}',

  -- Expected recurring annual value. NULL = unpriced (unknown); 0 = known to have no recurring value.
  expected_arr_minor      bigint CHECK (expected_arr_minor IS NULL OR expected_arr_minor BETWEEN 0 AND 900000000000000),
  currency                char(3) NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CAD')),
  value_basis             value_basis,
  target_decision_date    date,

  -- Qualification
  confirmed_problem       text,
  current_cost            text,
  current_cost_basis      cost_basis NOT NULL DEFAULT 'unknown',
  incumbent_tools         text,
  gap_to_address          text,
  buying_path             text,          -- who signs, procurement and security review
  approval_criteria       text,          -- what would make the buyer approve a pilot or deployment
  blockers                text,          -- legal, procurement, security blockers

  -- Technical review
  systems_and_data        text,
  constraints             text,          -- access, residency, confidentiality, deployment
  feasibility_status      feasibility_status NOT NULL DEFAULT 'not_requested',
  feasibility_notes       text,
  delivery_effort         text,
  open_unknowns           text,
  feasibility_reviewed_by uuid REFERENCES users(id),
  feasibility_reviewed_at timestamptz,

  -- Proposal / contracting / close
  scope                   text,
  proposal_ref            text,          -- proposal and version actually under review
  signed_agreement_ref    text,
  loss_reason             text,
  revisit_date            date,
  closed_at               timestamptz,

  version                 integer NOT NULL DEFAULT 1,
  archived_at             timestamptz,
  created_by              uuid NOT NULL REFERENCES users(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((expected_arr_minor IS NULL) = (value_basis IS NULL)),
  CHECK (parent_opportunity_id IS NULL OR parent_opportunity_id <> id),
  CHECK ((stage IN ('closed_won', 'closed_lost')) = (closed_at IS NOT NULL)),
  CHECK (stage <> 'closed_lost' OR loss_reason IS NOT NULL)
);
CREATE INDEX opportunities_ws_stage_idx ON opportunities(workspace_id, stage) WHERE archived_at IS NULL;
CREATE INDEX opportunities_account_idx ON opportunities(account_id);

CREATE TYPE buying_role AS ENUM
  ('business_owner', 'economic_buyer', 'champion', 'technical_evaluator', 'security_reviewer',
   'procurement', 'legal', 'end_user', 'influencer', 'other');

-- A contact's role is per opportunity: the same person can play different roles on different deals.
CREATE TABLE opportunity_contacts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id),
  opportunity_id  uuid NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  contact_id      uuid NOT NULL REFERENCES contacts(id),
  role            buying_role NOT NULL,
  note            text,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (opportunity_id, contact_id, role)
);
CREATE INDEX opportunity_contacts_opp_idx ON opportunity_contacts(opportunity_id);

CREATE TYPE pilot_status AS ENUM ('proposed', 'contracted', 'running', 'passed', 'failed', 'cancelled');

-- Pilots are linked to an opportunity; they are not a pipeline stage.
CREATE TABLE pilots (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         uuid NOT NULL REFERENCES workspaces(id),
  opportunity_id       uuid NOT NULL REFERENCES opportunities(id),
  name                 text NOT NULL CHECK (length(trim(name)) > 0),
  status               pilot_status NOT NULL DEFAULT 'proposed',
  sponsor_contact_id   uuid REFERENCES contacts(id),
  scope                text,
  baseline             text,
  success_metric       text,
  target               text,
  acceptance_criteria  text,
  start_date           date,
  end_date             date,
  decision_date        date,
  results              text,
  version              integer NOT NULL DEFAULT 1,
  created_by           uuid NOT NULL REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);
CREATE INDEX pilots_opp_idx ON pilots(opportunity_id);

-- Pilot and project fees are one-time; only 'recurring' lines can ever contribute to ARR.
-- pass_through (third-party spend re-billed at cost) never counts as ARR or one-time services bookings.
-- Amounts are net of tax.
CREATE TYPE revenue_kind AS ENUM ('pilot', 'project', 'recurring', 'pass_through');
CREATE TYPE revenue_status AS ENUM ('proposed', 'signed', 'cancelled');
CREATE TYPE recurring_interval AS ENUM ('month', 'quarter', 'year');

CREATE TABLE revenue_lines (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES workspaces(id),
  account_id          uuid NOT NULL REFERENCES accounts(id),
  opportunity_id      uuid NOT NULL REFERENCES opportunities(id),
  pilot_id            uuid REFERENCES pilots(id),
  kind                revenue_kind NOT NULL,
  status              revenue_status NOT NULL DEFAULT 'proposed',
  description         text NOT NULL CHECK (length(trim(description)) > 0),
  agreement_ref       text,
  currency            char(3) NOT NULL CHECK (currency IN ('USD', 'CAD')),
  -- Per-interval amount for recurring lines, total amount otherwise. NULL = not yet priced.
  amount_minor        bigint CHECK (amount_minor IS NULL OR amount_minor BETWEEN 0 AND 900000000000000),
  recurring_interval  recurring_interval,
  start_date          date,
  end_date            date,
  signed_on           date,
  activated_on        date,    -- recurring lines count toward live ARR only once activated
  version             integer NOT NULL DEFAULT 1,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'recurring') = (recurring_interval IS NOT NULL)),
  CHECK (kind = 'recurring' OR activated_on IS NULL),
  CHECK (pilot_id IS NULL OR kind = 'pilot'),
  CHECK (status <> 'signed' OR (amount_minor IS NOT NULL AND agreement_ref IS NOT NULL AND signed_on IS NOT NULL)),
  CHECK (activated_on IS NULL OR status = 'signed'),
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);
CREATE INDEX revenue_lines_opp_idx ON revenue_lines(opportunity_id);
CREATE INDEX revenue_lines_ws_idx ON revenue_lines(workspace_id, kind, status);

-- Notes and tasks can now point at an opportunity on the same account.
ALTER TABLE notes ADD COLUMN opportunity_id uuid REFERENCES opportunities(id);
ALTER TABLE tasks ADD COLUMN opportunity_id uuid REFERENCES opportunities(id);
CREATE INDEX tasks_opportunity_idx ON tasks(opportunity_id) WHERE opportunity_id IS NOT NULL;

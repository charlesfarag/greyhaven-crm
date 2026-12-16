-- Milestone 1: shared foundation.
-- Every business table carries an explicit workspace_id. IDs are UUIDs.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE workspaces (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  display_name  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- External identities from the identity provider (OIDC issuer + subject).
-- No passwords are stored anywhere in this database.
CREATE TABLE user_identities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer      text NOT NULL,
  subject     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);

CREATE TYPE member_role AS ENUM ('admin', 'sales_manager', 'sales_rep', 'solutions_engineer', 'viewer');

CREATE TABLE memberships (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id),
  user_id       uuid NOT NULL REFERENCES users(id),
  role          member_role NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  version       integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  bytea NOT NULL UNIQUE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TYPE prospecting_status AS ENUM
  ('research', 'ready_to_contact', 'contacted', 'engaged', 'nurture', 'disqualified');

CREATE TABLE accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL REFERENCES workspaces(id),
  display_name        text NOT NULL CHECK (length(trim(display_name)) > 0),
  legal_name          text,
  normalized_name     text NOT NULL,
  external_ref        text,             -- preserved workbook / shared account ID
  parent_account_id   uuid REFERENCES accounts(id),
  owner_user_id       uuid REFERENCES users(id),
  prospecting_status  prospecting_status NOT NULL DEFAULT 'research',
  icp_tags            text[] NOT NULL DEFAULT '{}',
  fit_flags           text[] NOT NULL DEFAULT '{}',
  size_guide_exception boolean NOT NULL DEFAULT false,
  size_note           text,
  -- NULL means unknown; 0 is never used as a stand-in for unknown.
  employee_count_min  integer CHECK (employee_count_min IS NULL OR employee_count_min >= 0),
  employee_count_max  integer CHECK (employee_count_max IS NULL OR employee_count_max >= 0),
  source              text,
  workflow_hypothesis text,
  version             integer NOT NULL DEFAULT 1,
  archived_at         timestamptz,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_account_id IS NULL OR parent_account_id <> id),
  CHECK (employee_count_min IS NULL OR employee_count_max IS NULL OR employee_count_min <= employee_count_max)
);
CREATE INDEX accounts_ws_idx ON accounts(workspace_id) WHERE archived_at IS NULL;
CREATE INDEX accounts_ws_name_idx ON accounts(workspace_id, normalized_name);
CREATE UNIQUE INDEX accounts_ws_external_ref_uq ON accounts(workspace_id, external_ref) WHERE external_ref IS NOT NULL;

-- Normalized domains are duplicate *signals*, not unique keys:
-- subsidiaries and separate buying units may share one.
CREATE TABLE account_domains (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  domain        text NOT NULL,
  is_primary    boolean NOT NULL DEFAULT false,
  UNIQUE (account_id, domain)
);
CREATE INDEX account_domains_lookup_idx ON account_domains(workspace_id, domain);

CREATE TYPE location_basis AS ENUM ('verified_hq', 'reported_hq', 'office', 'branch', 'unverified');

CREATE TABLE account_locations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspaces(id),
  account_id     uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  country        char(2) NOT NULL DEFAULT 'CA',
  province       text,       -- ISO 3166-2 subdivision code, e.g. ON, QC
  city           text,
  location_basis location_basis NOT NULL DEFAULT 'unverified',
  CHECK (country <> 'CA' OR province IS NULL OR province IN
    ('AB','BC','MB','NB','NL','NS','NT','NU','ON','PE','QC','SK','YT'))
);
CREATE INDEX account_locations_account_idx ON account_locations(account_id);

CREATE TYPE verification_state AS ENUM ('verified', 'unverified');

CREATE TABLE research_evidence (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  field           text NOT NULL,        -- which field/claim this supports
  claim           text NOT NULL,
  source_url      text,
  source_file     text,
  research_date   date,
  verification    verification_state NOT NULL DEFAULT 'unverified',
  original_value  text,                 -- value exactly as it appeared in the source
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (source_url IS NOT NULL OR source_file IS NOT NULL)
);
CREATE INDEX research_evidence_account_idx ON research_evidence(account_id);

CREATE TABLE contacts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          uuid NOT NULL REFERENCES workspaces(id),
  full_name             text NOT NULL CHECK (length(trim(full_name)) > 0),
  business_email        citext,
  phone                 text,
  title                 text,
  relationship_context  text,
  owner_user_id         uuid REFERENCES users(id),
  -- Outreach evidence: recorded, never inferred from a published address.
  outreach_basis        text,
  outreach_basis_evidence text,
  outreach_basis_reviewed_by uuid REFERENCES users(id),
  outreach_basis_reviewed_at timestamptz,
  suppressed            boolean NOT NULL DEFAULT false,
  suppression_reason    text,
  version               integer NOT NULL DEFAULT 1,
  archived_at           timestamptz,
  created_by            uuid NOT NULL REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT suppressed OR suppression_reason IS NOT NULL)
);
CREATE INDEX contacts_ws_idx ON contacts(workspace_id) WHERE archived_at IS NULL;
CREATE INDEX contacts_ws_email_idx ON contacts(workspace_id, business_email);

CREATE TABLE contact_affiliations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id),
  contact_id    uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title         text,
  is_current    boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contact_id, account_id)
);
CREATE INDEX contact_affiliations_account_idx ON contact_affiliations(account_id);

-- Notes are append-only and always attributed.
CREATE TABLE notes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id),
  account_id      uuid NOT NULL REFERENCES accounts(id),
  contact_id      uuid REFERENCES contacts(id),
  body            text NOT NULL CHECK (length(trim(body)) > 0),
  source_message_ref text,   -- link/reference to an email; no mailbox sync in M1
  author_user_id  uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notes_account_idx ON notes(account_id, created_at DESC);

CREATE TYPE task_status AS ENUM ('open', 'completed', 'cancelled');

CREATE TABLE tasks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id),
  account_id      uuid NOT NULL REFERENCES accounts(id),
  contact_id      uuid REFERENCES contacts(id),
  title           text NOT NULL CHECK (length(trim(title)) > 0),
  due_at          timestamptz NOT NULL,
  owner_user_id   uuid NOT NULL REFERENCES users(id),
  status          task_status NOT NULL DEFAULT 'open',
  completed_at    timestamptz,
  completed_by    uuid REFERENCES users(id),
  version         integer NOT NULL DEFAULT 1,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL AND completed_by IS NOT NULL))
);
CREATE INDEX tasks_ws_owner_due_idx ON tasks(workspace_id, owner_user_id, due_at) WHERE status = 'open';
CREATE INDEX tasks_account_idx ON tasks(account_id);

-- Attributed, append-only audit trail for material changes.
CREATE TABLE audit_events (
  id            bigserial PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id),
  actor_user_id uuid NOT NULL REFERENCES users(id),
  entity_type   text NOT NULL,
  entity_id     uuid NOT NULL,
  action        text NOT NULL,
  before        jsonb,
  after         jsonb,
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_entity_idx ON audit_events(workspace_id, entity_type, entity_id, created_at);

CREATE OR REPLACE FUNCTION reject_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER notes_no_update BEFORE UPDATE OR DELETE ON notes
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

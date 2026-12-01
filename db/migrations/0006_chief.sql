-- Chief of Staff.

create table platform.proposals (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  actor text not null,
  ticket_id text null,
  title text not null,
  impact text not null,
  cost_musd bigint not null check (cost_musd >= 0),
  recurring boolean not null,
  reversible boolean not null,
  visibility text not null check (visibility in ('internal', 'customer', 'public')),
  action_types text[] not null,
  measure text not null,
  undo text not null,
  stop_rule text not null,
  tier smallint not null check (tier in (0, 1, 2)),
  from_owner boolean not null,
  status text not null check (status in ('open', 'approved', 'rejected', 'expired')),
  review_artifact_id uuid null references platform.artifacts(id),
  decided_at timestamptz null,
  expires_at timestamptz not null
);
create index proposals_open on platform.proposals (business_id, status, expires_at);

create table platform.owner_decisions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  proposal_id uuid not null unique references platform.proposals(id),
  objection text null,
  evidence_refs jsonb not null default '[]',
  chief_prediction text null,
  alternative text null,
  owner_choice text null check (owner_choice in ('proceed', 'change', 'drop')),
  owner_prediction text null,
  right_party text null check (right_party in ('chief', 'owner', 'neither')),
  outcome_note text null,
  outcome_at timestamptz null
);

create table platform.assumptions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  claim text not null,
  status text not null check (status in ('measured', 'owner_belief', 'guess')),
  evidence_ref text null,
  updated_at timestamptz not null default now(),
  check (status <> 'measured' or (evidence_ref is not null and evidence_ref <> ''))
);

create table platform.experiments (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  ticket_id text null,
  hypothesis text not null,
  metric text not null,
  budget_musd bigint not null check (budget_musd >= 0),
  stop_rule jsonb not null,
  status text not null check (status in ('running', 'stopped', 'completed')),
  result text null,
  restart_reason text null,
  started_at timestamptz not null,
  ended_at timestamptz null
);
create index experiments_running on platform.experiments (business_id, status);

create table platform.stepins (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  ticket_id text null,
  reason text not null,
  dedupe_key text not null unique,
  decision jsonb null,
  handled_at timestamptz null
);

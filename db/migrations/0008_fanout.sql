-- fan-out, warehouse and email.

create table platform.spawn_runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  ticket_id text not null,
  run_id uuid null references platform.runs(id),
  ticket_type text not null,
  brief jsonb not null,
  phase text not null check (phase in ('pilot', 'pilot_reviewed', 'running', 'awaiting_review', 'accepted', 'rejected')),
  rerun_count int not null default 0,
  worker_attempt_index int not null default 0,
  sample_item_keys jsonb null,
  batch_artifact_id uuid null references platform.artifacts(id),
  -- The worker list, checks and sample rule fixed when the spawn run started.
  settings jsonb not null default '{}'
);
create index spawn_runs_ticket on platform.spawn_runs (ticket_id);

create table platform.spawn_items (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  spawn_run_id uuid not null references platform.spawn_runs(id),
  item_key text not null,
  input jsonb not null,
  output jsonb null,
  state text not null check (state in ('pending', 'ok', 'failed', 'flagged')),
  reasons jsonb not null default '[]',
  unique (spawn_run_id, item_key)
);

create table platform.utilities (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null unique,
  version text not null,
  kind text not null check (kind in ('script', 'workflow', 'tool_wrapper', 'library')),
  status text not null check (status in ('candidate', 'trial', 'stable', 'quarantined', 'archived')),
  side_effects text not null check (side_effects in ('none', 'send', 'spend', 'delete')),
  card jsonb not null,
  owner_agent text not null,
  team_slug text not null,
  business_id uuid null references platform.businesses(id),
  use_count int not null default 0,
  ok_streak int not null default 0,
  last_used_at timestamptz null
);

create table platform.utility_calls (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  utility_id uuid not null references platform.utilities(id),
  version text not null,
  business_id uuid not null references platform.businesses(id),
  actor text not null,
  ticket_id text null,
  ok boolean not null,
  duration_ms int not null
);
create index utility_calls_utility on platform.utility_calls (utility_id, created_at);

create table platform.audit_flags (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  run_id uuid null references platform.runs(id),
  kind text not null,
  detail text not null
);

create table platform.email_sends (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  publish_action_id uuid not null references platform.publish_actions(id),
  email_hash text not null,
  sent_at timestamptz not null
);
create index email_sends_business_time on platform.email_sends (business_id, sent_at);

create table platform.email_suppressions (
  business_id uuid not null references platform.businesses(id),
  email_hash text not null,
  created_at timestamptz not null default now(),
  reason text not null check (reason in ('bounce', 'complaint', 'manual')),
  primary key (business_id, email_hash)
);

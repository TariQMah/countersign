create schema if not exists platform;

create table platform.businesses (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  slug text not null unique,
  name text not null,
  timezone text not null default 'UTC',
  monthly_ceiling_musd bigint not null default 0,
  ad_budget_monthly_musd bigint not null default 0,
  stop_date date null,
  stop_budget_musd bigint null,
  stop_review_open boolean not null default false,
  paused boolean not null default false
);

create table platform.teams (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  slug text not null,
  monthly_ceiling_musd bigint not null default 0,
  paused boolean not null default false,
  unique (business_id, slug)
);

create table platform.agents (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  team_id uuid not null references platform.teams(id),
  slug text not null,
  monthly_ceiling_musd bigint not null default 0,
  paused boolean not null default false,
  unique (business_id, slug)
);

create table platform.objectives (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  agent_id uuid not null references platform.agents(id),
  week text not null,
  objective text not null,
  metric text not null,
  source text not null check (source in ('owner', 'chief'))
);

create table platform.ticket_meta (
  ticket_id text primary key,
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  agent_id uuid not null references platform.agents(id),
  ticket_type text not null,
  tier smallint not null check (tier in (0, 1, 2)),
  repo text null,
  goal_ref text not null,
  definition_of_done text not null,
  status text not null check (status in ('open', 'in_progress', 'in_review', 'awaiting_owner', 'done', 'cancelled')),
  bounce_count int not null default 0,
  updated_at timestamptz not null default now()
);

create table platform.runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  ticket_id text not null,
  agent_id uuid not null references platform.agents(id),
  status text not null check (status in ('running', 'succeeded', 'failed', 'ceiling_hit', 'requeued')),
  attempt_index int not null default 0,
  revision_count int not null default 0,
  step_count int not null default 0,
  tokens_in bigint not null default 0,
  tokens_out bigint not null default 0,
  cost_musd bigint not null default 0,
  checkpoint jsonb not null default '{}',
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ended_at timestamptz null
);
create unique index runs_one_running_per_ticket on platform.runs (ticket_id) where status = 'running';
create index runs_ticket on platform.runs (ticket_id);

create table platform.seat_usage (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  run_id uuid not null references platform.runs(id),
  business_id uuid not null references platform.businesses(id),
  agent_id uuid not null references platform.agents(id),
  seat text not null,
  effort text not null,
  tokens_in bigint not null,
  tokens_out bigint not null,
  wall_seconds int not null,
  exit_code int not null
);

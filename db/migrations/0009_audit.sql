-- audit and tuning.

create table platform.eval_tasks (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid null references platform.businesses(id),
  ticket_type text not null,
  input jsonb not null,
  expected jsonb null,
  tags text[] not null default '{}',
  source text not null check (source in ('hand_labelled', 'shadow', 'audited'))
);
create index eval_tasks_type on platform.eval_tasks (business_id, ticket_type, created_at);

create table platform.replay_results (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  replay_id uuid not null,
  ticket_type text not null,
  model text not null,
  eval_task_id uuid not null references platform.eval_tasks(id) on delete cascade,
  passed boolean not null,
  cost_musd bigint not null
);

create table platform.shadow_results (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  ticket_type text not null,
  ticket_id text not null,
  incumbent_model text not null,
  challenger_model text not null,
  incumbent_pass boolean not null,
  challenger_pass boolean not null,
  incumbent_cost_musd bigint not null,
  challenger_cost_musd bigint not null
);

create table platform.prompt_trials (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  prompt_path text not null,
  ticket_type text not null,
  candidate_sha text not null,
  share_percent int not null,
  status text not null check (status in ('running', 'promoted', 'rolled_back')),
  candidate_runs int not null default 0,
  candidate_pass int not null default 0,
  incumbent_runs int not null default 0,
  incumbent_pass int not null default 0,
  ended_at timestamptz null
);
create unique index prompt_trials_one_running on platform.prompt_trials (prompt_path) where status = 'running';

create table platform.deferred_jobs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  job text not null,
  args jsonb not null,
  reason text not null,
  run_after date not null
);

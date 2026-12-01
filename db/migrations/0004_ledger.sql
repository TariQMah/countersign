create table platform.ledger_entries (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  team_id uuid null references platform.teams(id),
  agent_id uuid null references platform.agents(id),
  ticket_id text null,
  category text not null check (category in ('revenue', 'payment_fee', 'refund', 'chargeback', 'ad_spend', 'model_spend', 'seat', 'tool')),
  amount_musd bigint not null check (amount_musd >= 0),
  occurred_on date not null,
  source text not null,
  external_ref text not null,
  unique (source, external_ref)
);
create index ledger_entries_business_day on platform.ledger_entries (business_id, occurred_on);

create table platform.demand_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  step text not null check (step in ('signup', 'pricing_answer', 'deposit')),
  email_hash text not null,
  amount_musd bigint null,
  utm_source text not null default '',
  utm_medium text not null default '',
  utm_campaign text not null default '',
  utm_content text not null default '',
  occurred_at timestamptz not null,
  external_ref text not null unique
);
create index demand_events_business_time on platform.demand_events (business_id, occurred_at);

create table platform.web_events_daily (
  business_id uuid not null references platform.businesses(id),
  day date not null,
  name text not null,
  utm_source text not null,
  utm_campaign text not null,
  utm_content text not null,
  created_at timestamptz not null default now(),
  count int not null,
  primary key (business_id, day, name, utm_source, utm_campaign, utm_content)
);

create table platform.job_runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  job text not null,
  started_at timestamptz not null,
  ended_at timestamptz null,
  ok boolean null,
  detail text null
);
create index job_runs_job on platform.job_runs (job, started_at);

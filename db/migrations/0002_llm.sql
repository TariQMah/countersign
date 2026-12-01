create table platform.llm_calls (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  run_id uuid null references platform.runs(id),
  business_id uuid not null references platform.businesses(id),
  actor text not null,
  purpose text not null,
  ticket_type text null,
  model text not null,
  vendor text not null,
  provider text not null,
  effort text not null check (effort in ('none', 'minimal', 'low', 'medium', 'high', 'max')),
  data_class text not null check (data_class in ('none', 'reddit', 'personal')),
  tokens_in bigint not null,
  tokens_cached bigint not null,
  tokens_out bigint not null,
  tokens_reasoning bigint not null,
  cost_musd bigint not null,
  session_id text not null,
  ok boolean not null,
  error_code text null
);
create index llm_calls_business_month on platform.llm_calls (business_id, created_at);
create index llm_calls_run on platform.llm_calls (run_id);

create table platform.notifications (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid null references platform.businesses(id),
  kind text not null,
  body text not null,
  dedupe_key text null unique,
  sent_at timestamptz null
);
create index notifications_unsent on platform.notifications (created_at) where sent_at is null;

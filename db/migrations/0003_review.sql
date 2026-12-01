create table platform.artifacts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  ticket_id text null,
  run_id uuid null references platform.runs(id),
  kind text not null check (kind in ('diff', 'text', 'json', 'email_template', 'ad_variant', 'report', 'utility', 'batch')),
  path text not null,
  sha256 text not null,
  bytes bigint not null,
  summary text not null,
  author_model text null,
  author_vendor text null,
  delegated boolean not null default false
);
create index artifacts_ticket on platform.artifacts (ticket_id);
create index artifacts_sha on platform.artifacts (sha256);

create table platform.reviews (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  artifact_id uuid not null references platform.artifacts(id),
  artifact_sha256 text not null,
  level text not null check (level in ('L0', 'L1', 'L2', 'L3', 'L4')),
  reviewer text not null,
  reviewer_vendor text null,
  verdict text not null check (verdict in ('pass', 'fail')),
  reasons jsonb not null,
  confidence text null
);
create index reviews_artifact on platform.reviews (artifact_id, level, created_at);

create table platform.approvals (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  subject_kind text not null check (subject_kind in ('publish_action', 'proposal')),
  subject_id uuid not null,
  summary text not null,
  status text not null check (status in ('pending', 'approved', 'denied', 'expired')),
  decided_at timestamptz null
);
create index approvals_pending on platform.approvals (business_id, status);

create table platform.publish_actions (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  idempotency_key text not null unique,
  business_id uuid not null references platform.businesses(id),
  actor text not null,
  ticket_id text null,
  action_type text not null check (action_type in ('merge', 'deploy', 'email_send', 'ad_campaign_create',
    'ad_campaign_pause', 'ad_budget_raise', 'post_owned_channel', 'refund', 'data_delete', 'schema_migration',
    'recurring_cost', 'pricing_change', 'legal_terms')),
  tier smallint not null check (tier in (0, 1, 2)),
  artifact_id uuid null references platform.artifacts(id),
  payload jsonb not null,
  status text not null check (status in ('refused', 'awaiting_owner', 'executed', 'failed')),
  reason text null,
  approval_id uuid null references platform.approvals(id),
  executed_at timestamptz null
);

create table platform.action_trust (
  business_id uuid not null references platform.businesses(id),
  action_type text not null check (action_type in ('merge', 'deploy', 'email_send', 'ad_campaign_create',
    'ad_campaign_pause', 'ad_budget_raise', 'post_owned_channel', 'refund', 'data_delete', 'schema_migration',
    'recurring_cost', 'pricing_change', 'legal_terms')),
  created_at timestamptz not null default now(),
  mode text not null default 'ask_first' check (mode in ('ask_first', 'act_then_report')),
  clean_approvals int not null default 0,
  primary key (business_id, action_type)
);

create table platform.incidents (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  action_type text not null,
  description text not null,
  opened_by text not null,
  report_artifact_id uuid null references platform.artifacts(id),
  resolved_at timestamptz null
);
create index incidents_open on platform.incidents (business_id, action_type) where resolved_at is null;

create table platform.message_reads (
  ticket_id text not null,
  actor text not null,
  created_at timestamptz not null default now(),
  last_read_message_id text not null,
  read_at timestamptz not null,
  primary key (ticket_id, actor)
);

create table platform.planted_results (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  batch_id uuid not null,
  level text not null check (level in ('L0', 'L1', 'L2', 'L3', 'L4')),
  ticket_type text not null,
  item_id text not null,
  is_defect boolean not null,
  verdict text not null check (verdict in ('pass', 'fail'))
);

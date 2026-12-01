-- Ads desk.

create table platform.ad_campaigns (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  platform text not null,
  external_id text not null,
  slug text not null unique,
  name text not null,
  daily_budget_musd bigint not null check (daily_budget_musd > 0),
  start_date date not null,
  end_date date not null,
  status text not null check (status in ('active', 'paused', 'ended')),
  variant_artifact_id uuid not null references platform.artifacts(id),
  experiment_id uuid null references platform.experiments(id),
  check (end_date >= start_date)
);
create index ad_campaigns_business_status on platform.ad_campaigns (business_id, status);

create table platform.ad_spend_daily (
  ad_campaign_id uuid not null references platform.ad_campaigns(id),
  day date not null,
  spend_musd bigint not null check (spend_musd >= 0),
  impressions bigint not null check (impressions >= 0),
  clicks bigint not null check (clicks >= 0),
  primary key (ad_campaign_id, day)
);

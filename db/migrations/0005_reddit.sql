create table platform.reddit_inbox (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  url text not null,
  pasted_text text not null,
  processed_at timestamptz null,
  unique (business_id, url)
);

create table platform.reddit_threads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  reddit_inbox_id uuid null references platform.reddit_inbox(id),
  url text not null,
  subreddit text not null,
  body_artifact_id uuid not null references platform.artifacts(id),
  fit smallint not null check (fit between 0 and 5),
  fresh boolean not null,
  pain_category text not null,
  scored_at timestamptz not null
);

create table platform.pain_points (
  business_id uuid not null references platform.businesses(id),
  category text not null,
  phrase text not null,
  created_at timestamptz not null default now(),
  count int not null,
  last_seen timestamptz not null,
  primary key (business_id, category, phrase)
);

create table platform.reddit_drafts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  business_id uuid not null references platform.businesses(id),
  reddit_thread_id uuid not null references platform.reddit_threads(id),
  ticket_id text not null,
  artifact_id uuid not null references platform.artifacts(id),
  status text not null check (status in ('drafted', 'sent_to_owner', 'posted', 'skipped')),
  mentions_product boolean not null,
  tagged_url text null,
  posted_edited boolean null,
  decided_at timestamptz null
);

create table platform.digests (
  business_id uuid not null references platform.businesses(id),
  digest_date date not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz not null,
  primary key (business_id, digest_date)
);

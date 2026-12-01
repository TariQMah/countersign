-- The built-in control plane: tickets and their comment threads, stored next to the
-- platform's own tables. Used when CONTROL_PLANE_URL is not set (no Paperclip).

create table platform.cp_tickets (
  id uuid primary key default gen_random_uuid(),
  seq bigserial not null unique,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  business_slug text not null,
  agent text not null,
  title text not null,
  body text not null,
  status text not null default 'open'
    check (status in ('open', 'in_progress', 'in_review', 'awaiting_owner', 'done', 'cancelled'))
);

create index cp_tickets_assigned on platform.cp_tickets (business_slug, agent, seq)
  where status not in ('done', 'cancelled');

create table platform.cp_comments (
  id uuid primary key default gen_random_uuid(),
  seq bigserial not null unique,
  created_at timestamptz not null default clock_timestamp(),
  ticket_id uuid not null references platform.cp_tickets(id),
  -- Stored as `[<author>] <body>`; a body with no prefix was written by the owner.
  raw text not null
);

create index cp_comments_ticket on platform.cp_comments (ticket_id, seq);

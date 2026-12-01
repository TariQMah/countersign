-- D1 tables of the waitlist site. Apply with:
--   wrangler d1 execute waitlist-<business> --env <business> --remote --file sites/waitlist/schema.sql
create table if not exists waitlist (
  email text primary key, email_hash text not null, optin integer not null default 0,
  pricing_option text, utm_source text, utm_medium text, utm_campaign text, utm_content text,
  created_at text not null, unsubscribed_at text);
create table if not exists events (
  id integer primary key autoincrement, name text not null, email_hash text, value text,
  utm_source text not null default '', utm_medium text not null default '',
  utm_campaign text not null default '', utm_content text not null default '',
  created_at text not null);

/** The waitlist's storage: D1 in production, in memory in tests. */
export interface WaitlistRow {
  email: string;
  email_hash: string;
  optin: number;
  pricing_option: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  created_at: string;
  unsubscribed_at: string | null;
}

export interface Utm {
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
}

export interface EventRow extends Utm {
  id: number;
  name: string;
  email_hash: string | null;
  value: string | null;
  created_at: string;
}

export interface Store {
  getByEmail(email: string): Promise<WaitlistRow | null>;
  getByHash(hash: string): Promise<WaitlistRow | null>;
  /** Inserts the row if the email is absent; returns true when inserted. */
  insertIfAbsent(row: WaitlistRow): Promise<boolean>;
  setPricing(email: string, option: string): Promise<void>;
  setUnsubscribed(hash: string, at: string): Promise<void>;
  insertEvent(e: Omit<EventRow, 'id'>): Promise<void>;
}

/** Minimal D1 types, written here so no Cloudflare type package is needed. */
export interface D1Result<T> {
  results: T[];
  meta: { changes?: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<unknown>>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
}

export class D1Store implements Store {
  constructor(private readonly db: D1Database) {}

  getByEmail(email: string) {
    return this.db
      .prepare('select * from waitlist where email = ?')
      .bind(email)
      .first<WaitlistRow>();
  }
  getByHash(hash: string) {
    return this.db
      .prepare('select * from waitlist where email_hash = ?')
      .bind(hash)
      .first<WaitlistRow>();
  }
  async insertIfAbsent(r: WaitlistRow) {
    const res = await this.db
      .prepare(
        `insert into waitlist (email, email_hash, optin, pricing_option, utm_source, utm_medium, utm_campaign, utm_content, created_at, unsubscribed_at)
         values (?, ?, ?, null, ?, ?, ?, ?, ?, null) on conflict (email) do nothing`,
      )
      .bind(
        r.email,
        r.email_hash,
        r.optin,
        r.utm_source,
        r.utm_medium,
        r.utm_campaign,
        r.utm_content,
        r.created_at,
      )
      .run();
    return (res.meta.changes ?? 0) > 0;
  }
  async setPricing(email: string, option: string) {
    await this.db
      .prepare('update waitlist set pricing_option = ? where email = ?')
      .bind(option, email)
      .run();
  }
  async setUnsubscribed(hash: string, at: string) {
    await this.db
      .prepare('update waitlist set unsubscribed_at = ? where email_hash = ?')
      .bind(at, hash)
      .run();
  }
  async insertEvent(e: Omit<EventRow, 'id'>) {
    await this.db
      .prepare(
        `insert into events (name, email_hash, value, utm_source, utm_medium, utm_campaign, utm_content, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        e.name,
        e.email_hash,
        e.value,
        e.utm_source,
        e.utm_medium,
        e.utm_campaign,
        e.utm_content,
        e.created_at,
      )
      .run();
  }
}

export class MemoryStore implements Store {
  readonly waitlist: WaitlistRow[] = [];
  readonly events: EventRow[] = [];

  async getByEmail(email: string) {
    return this.waitlist.find((r) => r.email === email) ?? null;
  }
  async getByHash(hash: string) {
    return this.waitlist.find((r) => r.email_hash === hash) ?? null;
  }
  async insertIfAbsent(r: WaitlistRow) {
    if (this.waitlist.some((x) => x.email === r.email)) return false;
    this.waitlist.push({ ...r });
    return true;
  }
  async setPricing(email: string, option: string) {
    const r = this.waitlist.find((x) => x.email === email);
    if (r) r.pricing_option = option;
  }
  async setUnsubscribed(hash: string, at: string) {
    const r = this.waitlist.find((x) => x.email_hash === hash);
    if (r) r.unsubscribed_at = at;
  }
  async insertEvent(e: Omit<EventRow, 'id'>) {
    this.events.push({ id: this.events.length + 1, ...e });
  }
}

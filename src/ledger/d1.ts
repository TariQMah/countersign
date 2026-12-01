import { PlatformError } from '../errors.js';

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';

/** Reads a business's D1 database through the Cloudflare D1 query API. */
export class D1Client {
  constructor(
    private readonly o: {
      token: string;
      accountId: string;
      databaseId: string;
      apiUrl?: string;
      fetch?: typeof fetch;
    },
  ) {}

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const url = `${(this.o.apiUrl ?? CLOUDFLARE_API).replace(/\/+$/, '')}/accounts/${this.o.accountId}/d1/database/${this.o.databaseId}/query`;
    const res = await (this.o.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      result?: { results?: T[]; success?: boolean }[];
      errors?: { message?: string }[];
    };
    if (!res.ok || data.success === false || !data.result)
      throw new PlatformError(
        'd1_error',
        `D1 query failed: HTTP ${res.status} ${data.errors?.map((e) => e.message).join('; ') ?? ''}`,
      );
    return data.result.flatMap((r) => r.results ?? []);
  }
}

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOL_DEFS } from './definitions.js';

/** Forwards one tool call to the run's tool endpoint. */
export async function forward(
  url: string,
  token: string,
  name: string,
  args: unknown,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; body: unknown }> {
  const res = await fetchFn(`${url.replace(/\/+$/, '')}/tools/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });
  const body = await res.json().catch(() => ({ error: `http_${res.status}` }));
  return { ok: res.ok, body };
}

/** The MCP server over standard input and output. */
export function buildMcpServer(url: string, token: string, fetchFn: typeof fetch = fetch): Server {
  const server = new Server(
    { name: 'countersign', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_DEFS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const r = await forward(url, token, req.params.name, req.params.arguments, fetchFn);
    const isError = !r.ok || (typeof r.body === 'object' && r.body !== null && 'error' in r.body);
    return { content: [{ type: 'text', text: JSON.stringify(r.body) }], isError };
  });
  return server;
}

/** countersign mcp-stdio --url <url> --token <token> */
export async function runMcpStdio(url: string, token: string): Promise<void> {
  await buildMcpServer(url, token).connect(new StdioServerTransport());
}

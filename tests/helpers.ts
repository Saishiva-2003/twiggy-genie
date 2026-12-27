import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listen } from '../server/src/app.ts';
import { seed } from '../server/src/data/seed.ts';
import { openDb } from '../server/src/db.ts';

export async function boot() {
  const url = process.env.DATABASE_URL;
  const db = await openDb(url ? { url } : { memory: true });
  await seed(db);
  const app = await listen(db, 0);
  const post = (path: string, body: unknown, token?: string, headers: Record<string, string> = {}) =>
    fetch(app.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
  const get = async (path: string, token?: string): Promise<any> => (await fetch(app.url + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })).json();
  const user = async (profile: object = {}): Promise<string> => ((await (await post('/api/eval/token', { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...profile })).json()) as any).token;

  /** A connected MCP client. Returns parsed data, or {error} for tool errors. */
  const mcp = async (token: string) => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
      const r: any = await client.callTool({ name, arguments: args });
      if (!r.isError) return r.structuredContent;
      try { return JSON.parse(r.content[0].text); } catch { return { error: { code: 'VALIDATION', message: r.content[0].text } }; }
    };
    return { client, call };
  };
  /** Sends one chat message and collects the events. */
  const chat = async (token: string, message: string, conversation_id?: string) => {
    const text = await (await post('/api/genie/chat', { message, conversation_id }, token)).text();
    const events: any[] = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    return {
      events, id: events.find((e) => e.type === 'conversation')?.id as string,
      reply: events.reduce((s, e) => (e.type === 'delta' ? s + e.text : e.type === 'reset' ? e.text : s), '') as string,
      tools: events.filter((e) => e.type === 'tool_call').map((e) => e.name as string),
      results: events.filter((e) => e.type === 'tool_result'),
      preview: events.find((e) => e.type === 'preview')?.preview,
      done: events.find((e) => e.type === 'done'),
    };
  };
  return { db, url: app.url, post, get, user, mcp, chat, close: async () => { await app.close(); await db.close(); } };
}
export type Harness = Awaited<ReturnType<typeof boot>>;

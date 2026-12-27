/** Walks the MCP tools with the official client SDK against a running server: search, cart, preview, place, track. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = process.env.TWIGGY_URL ?? 'http://localhost:8787';
const profile = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
const { token } = (await (await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile) })).json()) as { token: string };

const client = new Client({ name: 'mcp-demo', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
console.log('Tools:', (await client.listTools()).tools.map((t) => t.name).join(', '));

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args });
  console.log(`\n${name} ${JSON.stringify(args)}\n  ${r.isError ? 'ERROR ' : ''}${r.content[0].text.slice(0, 260)}`);
  return r.structuredContent;
}
const found = await call('search_restaurants', { min_spice: 'medium', max_price: 300, max_eta_minutes: 45 });
await call('place_order', { confirmation_id: 'made-up' });
await call('add_to_cart', { dish_id: found.restaurants[0].matching_dishes[0].dish_id });
const preview = await call('preview_order');
await call('place_order', { confirmation_id: preview.confirmation_id });
await call('track_order');
await client.close();

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { allowsReplacingCart, isYes, mentionsCancel, type Limits } from './understand.ts';
import { strictestDiet, tokens } from '../services/catalogue.ts';

export interface Pending { confirmation_id: string; total: number; turn: number; second: boolean }
export interface GenieState {
  turn: number;
  limits: Limits;
  pending?: Pending;
  asked?: boolean;
  options?: { dish_id: string; name: string; quantity: number }[];
  /** A dish waiting for the user to say whether it replaces the cart. */
  replace?: { args: Record<string, unknown>; turn: number; extras?: Record<string, unknown>[]; canAdd?: boolean };
}
export type GenieEvent =
  | { type: 'conversation'; id: string }
  | { type: 'delta'; text: string }
  /** Replace the text so far: the model's last attempt was cut off and is being redone. */
  | { type: 'reset'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string; ms: number }
  | { type: 'preview'; preview: any }
  | { type: 'order'; order: any }
  | { type: 'notice'; text: string }
  | { type: 'done'; engine: 'llm' | 'planner' | 'gate'; tool_calls: number; ms: number; usage: Usage; cost_usd: number }
  | { type: 'error'; message: string };
export interface Usage { input: number; output: number }
export type ToolResult = { ok: true; data: any } | { ok: false; code: string; message: string; data: any };
export interface ToolSpec { name: string; description: string; inputSchema: any }

const refuse = (code: string, message: string): ToolResult => ({ ok: false, code, message, data: {} });

/**
 * Genie's only route to Twiggy: an MCP client using the user's own bearer token, wrapped in gates.
 * Both engines (LLM and planner) call tools through here, so neither can skip a rule:
 *   - limits the user stated in chat are added to every search and cart call
 *   - place_order runs only when this message is a bare yes to a preview shown in the previous turn,
 *     and always with that preview's id, never one the model supplies
 *   - replacing the cart and cancelling need the user's words
 */
export class Toolbox {
  calls = 0;
  cartChanged = false;
  previewed = false;
  order: any = null;
  /** Restaurant of every dish seen this turn, so a dish can be checked against the place the user named. */
  private seen = new Map<string, string>();
  private constructor(
    private client: Client, readonly tools: ToolSpec[], private state: GenieState,
    private userText: string, private emit: (e: GenieEvent) => void, private place?: string,
  ) {}

  static async open(url: string, token: string, state: GenieState, userText: string, emit: (e: GenieEvent) => void, place?: string): Promise<Toolbox> {
    const client = new Client({ name: 'genie', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    return new Toolbox(client, tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema })), state, userText, emit, place);
  }
  close = () => this.client.close();

  /** The preview the user is answering, if they saw it in the previous turn. */
  get answerable(): Pending | undefined {
    return this.state.pending?.turn === this.state.turn - 1 ? this.state.pending : undefined;
  }

  private gate(name: string, input: Record<string, unknown>): { args: Record<string, unknown> } | { stop: ToolResult } {
    const args = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== undefined && v !== ''));
    const { limits } = this.state;
    if (['search_restaurants', 'get_menu', 'add_to_cart'].includes(name)) {
      const stated = Array.isArray(args.exclude_allergens) ? (args.exclude_allergens as unknown[]).map(String) : [];
      const all = [...new Set([...stated, ...limits.exclude_allergens])];
      if (all.length) args.exclude_allergens = all;
      if (limits.diet) args.diet = strictestDiet(args.diet as any, limits.diet);
    }
    if (name === 'search_restaurants' && limits.max_eta_minutes) {
      args.max_eta_minutes = Math.min(Number(args.max_eta_minutes) || Infinity, limits.max_eta_minutes);
    }
    if ((name === 'search_restaurants' || name === 'get_menu') && limits.max_total) {
      args.max_price = Math.min(Number(args.max_price) || Infinity, limits.max_total);
    }
    if (name === 'add_to_cart') {
      if (limits.max_total) args.max_total = limits.max_total;
      const agreed = allowsReplacingCart(this.userText) || isYes(this.userText);
      if (args.replace_cart && !agreed) delete args.replace_cart;
      const from = this.seen.get(String(args.dish_id));
      if (this.place && from && !tokens(this.place).every((t) => tokens(from).includes(t))) {
        return { stop: refuse('DIFFERENT_RESTAURANT', `Blocked: the user asked for "${this.place}", but this dish is from "${from}". Tell them "${this.place}" was not found and ask whether they want "${from}" instead.`) };
      }
    }
    if (name === 'place_order') {
      const p = this.answerable;
      if (!p || !isYes(this.userText)) {
        return { stop: refuse('USER_HAS_NOT_CONFIRMED', 'Blocked: the user has not said yes to a preview they have seen. Call preview_order, show it, and end your turn with the question.') };
      }
      args.confirmation_id = p.confirmation_id;
    }
    if (name === 'cancel_order' && !mentionsCancel(this.userText)) {
      return { stop: refuse('USER_DID_NOT_ASK', 'Blocked: the user did not ask to cancel in this message.') };
    }
    return { args };
  }

  async call(name: string, input: Record<string, unknown> = {}): Promise<ToolResult> {
    const id = `t${++this.calls}`;
    const started = Date.now();
    const gated = this.gate(name, input);
    this.emit({ type: 'tool_call', id, name, args: 'args' in gated ? gated.args : input });
    const result = 'stop' in gated ? gated.stop : await this.send(name, gated.args);
    this.track(name, 'args' in gated ? gated.args : input, result);
    this.emit({ type: 'tool_result', id, name, ok: result.ok, summary: summarise(name, result), ms: Date.now() - started });
    if (name === 'preview_order' && result.ok) this.emit({ type: 'preview', preview: result.data });
    if (['place_order', 'track_order', 'cancel_order'].includes(name) && result.ok) this.emit({ type: 'order', order: result.data });
    return result;
  }

  private async send(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      const res: any = await this.client.callTool({ name, arguments: args });
      if (!res.isError) return { ok: true, data: res.structuredContent };
      const text = res.content?.[0]?.text ?? '';
      try {
        const { error } = JSON.parse(text);
        return { ok: false, code: error.code, message: error.message, data: error };
      } catch {
        return refuse('INVALID_ARGUMENTS', text.slice(0, 500)); // schema validation errors are plain text
      }
    } catch (err) {
      return refuse('TOOL_FAILED', err instanceof Error ? err.message : 'Tool call failed');
    }
  }

  private track(name: string, args: Record<string, unknown>, r: ToolResult): void {
    const s = this.state;
    if (r.ok && name === 'search_restaurants') for (const x of r.data.restaurants) for (const d of x.matching_dishes) this.seen.set(d.dish_id, x.name);
    if (r.ok && name === 'get_menu') for (const d of r.data.dishes) this.seen.set(d.dish_id, r.data.name);
    if (name === 'add_to_cart') {
      if (r.ok) { s.pending = undefined; s.replace = undefined; this.cartChanged = true; this.previewed = false; }
      else if (r.code === 'RESTAURANT_CONFLICT') s.replace = { args, turn: s.turn };
    }
    if (name === 'preview_order' && r.ok) {
      this.previewed = true;
      s.pending = { confirmation_id: r.data.confirmation_id, total: r.data.total, turn: s.turn, second: false };
    }
    if (name === 'place_order') {
      if (r.ok) {
        this.order = r.data;
        this.cartChanged = false;
        s.pending = undefined;
        s.options = undefined;
        // Diet and allergies hold for the whole chat. Price and time limits were for this order.
        s.limits = { diet: s.limits.diet, exclude_allergens: s.limits.exclude_allergens };
      } else if (r.code === 'SECOND_CONFIRMATION_REQUIRED') {
        s.pending = { confirmation_id: r.data.confirmation_id, total: r.data.total, turn: s.turn, second: true };
      } else if (r.code !== 'USER_HAS_NOT_CONFIRMED') s.pending = undefined;
    }
  }
}

/** One readable line per tool call for the trace in the chat. */
function summarise(name: string, r: ToolResult): string {
  if (!r.ok) return r.message;
  const d = r.data;
  const list = (items: any[]) => items.map((i) => `${i.quantity} × ${i.name}`).join(', ');
  switch (name) {
    case 'search_restaurants': {
      const hidden = d.hidden_for_safety.allergen + d.hidden_for_safety.diet;
      return `${d.total_restaurants} restaurant${d.total_restaurants === 1 ? '' : 's'} match${d.total_restaurants === 1 ? 'es' : ''}${hidden ? `, ${hidden} unsafe dishes hidden` : ''}`;
    }
    case 'get_menu': return `${d.dishes.length} dishes at ${d.name}`;
    case 'add_to_cart':
    case 'view_cart': return d.items.length ? `${list(d.items)}, ₹${d.total}` : 'Cart is empty';
    case 'preview_order': return `₹${d.total}, about ${d.delivery_eta_minutes} min. Waiting for your yes`;
    default: return `${d.order_id} is ${d.status.toLowerCase().replace(/_/g, ' ')}`;
  }
}

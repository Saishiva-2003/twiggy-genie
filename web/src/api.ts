export interface User { id: string; name: string; email: string | null; address: string; city: string; diet: string; allergens: string[]; budget: number | null }
export interface CartItem { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; diet: string; added_by: string }
export interface Cart {
  restaurant: { restaurant_id: string; name: string; is_open: boolean } | null; items: CartItem[]; item_count: number; total: number;
  delivery_eta_minutes: number | null; limits: { diet: string; allergens_avoided: string[]; spending_limit: number | null }; over_limit: boolean; issues: { message: string }[];
}
export interface Order {
  order_id: string; status: string; restaurant: string; total: number; minutes_remaining: number; can_cancel: boolean;
  items: { name: string; quantity: number }[]; timeline: { status: string; at: string }[];
}
export interface Preview { confirmation_id: string; restaurant: { name: string }; items: CartItem[]; total: number; delivery_eta_minutes: number; delivery_address: string; payment_method: string; warnings: { message: string }[] }
export interface MenuDish { dish_id: string; name: string; price: number; diet: string; spice: string; eta_minutes: number }
export interface Group { host: string; restaurant: { name: string; is_open: boolean }; items: CartItem[]; total: number; menu: MenuDish[] }

export class ApiError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error?.message ?? 'Twiggy didn\'t respond. Is the server running?');
  return data;
}

/** Posts a chat message and calls onEvent for each server-sent event. */
export async function chat(message: string, conversationId: string | undefined, onEvent: (e: any) => void): Promise<void> {
  const res = await fetch('/api/genie/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, conversation_id: conversationId }) });
  if (!res.ok || !res.body) throw new ApiError(res.status, (await res.json().catch(() => null))?.error?.message ?? 'Genie didn\'t respond. Try again.');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!;
    for (const p of parts) if (p.startsWith('data: ')) onEvent(JSON.parse(p.slice(6)));
  }
}

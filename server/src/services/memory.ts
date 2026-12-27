import type { Queryable } from '../db.ts';
import { checkDish } from '../domain/safety.ts';
import { istHour } from '../domain/geo.ts';
import type { User } from './auth.ts';
import { isOpen, rulesFor, tokens, type Dish } from './catalogue.ts';

export interface Usual {
  restaurant_id: string; restaurant: string; times_ordered: number; is_open: boolean;
  items: { dish_id: string; name: string; quantity: number }[];
}

/**
 * "The usual": the basket the user has ordered most, newest first on ties. It is derived from past
 * orders on demand, so there is no separate profile to go stale. Dishes that no longer fit the
 * user's profile are dropped here, and add_to_cart checks them again.
 */
export async function usual(q: Queryable, user: User, restaurantQuery = ''): Promise<Usual | null> {
  const rows = await q.query(
    `SELECT o.id AS order_id, o.placed_at, r.id AS r_id, r.name AS r_name, r.is_open, r.opens, r.closes, oi.quantity, d.*
     FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN dishes d ON d.id = oi.dish_id JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED' ORDER BY o.placed_at DESC, d.id LIMIT 400`, [user.id]);
  const want = tokens(restaurantQuery);
  const orders = new Map<string, typeof rows>();
  for (const r of rows) {
    if (!want.every((t) => tokens(r.r_name).some((w) => w.startsWith(t)))) continue;
    orders.set(r.order_id, [...(orders.get(r.order_id) ?? []), r]);
  }
  const baskets = new Map<string, { count: number; rows: typeof rows }>();
  for (const items of orders.values()) {
    const key = items.map((i) => i.id).join('|');
    const b = baskets.get(key);
    if (b) b.count++;
    else baskets.set(key, { count: 1, rows: items });
  }
  const best = [...baskets.values()].sort((a, b) => b.count - a.count)[0];
  if (!best) return null;
  const items = best.rows.filter((r) => r.is_available && !checkDish(r as unknown as Dish, rulesFor(user)));
  if (!items.length) return null;
  const r = items[0];
  return {
    restaurant_id: r.r_id, restaurant: r.r_name, times_ordered: best.count, is_open: isOpen(r),
    items: items.map((i) => ({ dish_id: i.id, name: i.name, quantity: i.quantity })),
  };
}

/** Starter prompts for the current time of day in India. */
export function timeSuggestions(now = new Date()): { label: string; prompts: string[] } {
  const h = istHour(now);
  if (h >= 5 && h < 11) return { label: 'Good morning', prompts: ['Breakfast under ₹150', 'A dosa in 30 minutes', 'Something light and not spicy'] };
  if (h >= 11 && h < 16) return { label: 'Lunch time', prompts: ['A biryani under ₹300', 'Something spicy that arrives in 30 minutes', 'A North Indian lunch under ₹250'] };
  if (h >= 16 && h < 19) return { label: 'Evening snack', prompts: ['A quick snack under ₹150', 'Momos in 30 minutes', 'Something hot and spicy under ₹200'] };
  if (h >= 19 && h < 23) return { label: 'Dinner time', prompts: ['Something spicy under ₹300 in 30 minutes, no peanuts', 'Top rated dinner under ₹400', 'Kuch teekha 250 ke andar mangwao'] };
  return { label: 'Late night', prompts: ['Whatever arrives fastest', 'Noodles under ₹250', 'Something sweet'] };
}

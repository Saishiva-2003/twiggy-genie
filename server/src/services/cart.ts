import { createHash } from 'node:crypto';
import type { Db, Queryable, Row } from '../db.ts';
import { AppError } from '../errors.ts';
import { travelMinutes } from '../domain/geo.ts';
import { canonicalAllergens, checkDish, type Diet, type SafetyRules } from '../domain/safety.ts';
import type { User } from './auth.ts';
import { dishView, distanceFn, getRestaurant, isOpen, rulesFor, rupees, strictestDiet, type Dish } from './catalogue.ts';
import { publish } from './events.ts';

export const MAX_QUANTITY = 20;

export interface AddToCart {
  dish_id: string; restaurant_id?: string; quantity?: number; mode?: 'add' | 'set';
  replace_dish_id?: string; replace_cart?: boolean;
  diet?: Diet; exclude_allergens?: string[]; max_total?: number;
  added_by?: string;
}
type Item = Dish & { quantity: number; added_by: string };
export interface CartState {
  row: Row; restaurant: Row | null; items: Item[]; rules: SafetyRules; totalPaise: number;
  prep: number; travel: number; capPaise: number | null; hash: string; issues: { code: string; message: string; dish_id?: string }[];
}

/** Locks the user's cart row, so edits, previews and order placement for one user can't interleave. */
async function lockCart(q: Queryable, userId: string): Promise<Row> {
  await q.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
  const [row] = await q.query('SELECT * FROM carts WHERE user_id = $1 FOR UPDATE', [userId]);
  return row;
}

/** Reads the cart and re-checks everything against live data. Used by view, preview and place. */
export async function loadCart(q: Queryable, user: User, lock = false): Promise<CartState> {
  const row = lock
    ? await lockCart(q, user.id)
    : ((await q.query('SELECT * FROM carts WHERE user_id = $1', [user.id]))[0] ??
      { user_id: user.id, restaurant_id: null, extra_allergens: [], extra_diet: null, max_total_paise: null, group_code: null });
  const items = await q.query<Item>(
    `SELECT d.*, ci.quantity, ci.added_by FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.user_id = $1 ORDER BY ci.added_at, d.id`, [user.id]);
  const [restaurant = null] = row.restaurant_id ? await q.query('SELECT * FROM restaurants WHERE id = $1', [row.restaurant_id]) : [];
  const rules = rulesFor(user, { diet: row.extra_diet, exclude_allergens: row.extra_allergens });
  const issues: CartState['issues'] = [];
  for (const d of items) {
    const v = checkDish(d, rules);
    if (v) issues.push({ code: v.code, message: v.message, dish_id: d.id });
    if (!d.is_available) issues.push({ code: 'DISH_UNAVAILABLE', message: `"${d.name}" is sold out.`, dish_id: d.id });
  }
  if (restaurant && !isOpen(restaurant)) issues.push({ code: 'RESTAURANT_CLOSED', message: `${restaurant.name} is closed right now.` });
  const totalPaise = items.reduce((s, i) => s + i.price_paise * i.quantity, 0);
  const travel = restaurant ? travelMinutes((await distanceFn(q, user))(restaurant)) : 0;
  const hash = createHash('sha256').update(JSON.stringify([
    row.restaurant_id, items.map((i) => [i.id, i.quantity, i.price_paise, i.added_by]).sort(),
    rules, row.max_total_paise, user.budget, user.address, user.city,
  ])).digest('hex');
  return {
    row, restaurant, items, rules, totalPaise, travel, issues, hash,
    prep: Math.max(0, ...items.map((i) => i.prep_minutes)),
    capPaise: row.max_total_paise ?? (user.budget === null ? null : Math.round(user.budget * 100)),
  };
}

export const cartView = (c: CartState) => ({
  restaurant: c.restaurant
    ? { restaurant_id: c.restaurant.id as string, name: c.restaurant.name as string, is_open: isOpen(c.restaurant) }
    : null,
  items: c.items.map((i) => {
    const { dish_id, name, price, diet, jain_friendly, spice, allergens } = dishView(i);
    return { dish_id, name, quantity: i.quantity, unit_price: price, line_total: rupees(i.price_paise * i.quantity), diet, jain_friendly, spice, allergens, added_by: i.added_by };
  }),
  item_count: c.items.reduce((s, i) => s + i.quantity, 0),
  total: rupees(c.totalPaise),
  delivery_eta_minutes: c.items.length ? c.prep + c.travel : null,
  limits: { diet: c.rules.diets[0], allergens_avoided: c.rules.allergens, spending_limit: c.capPaise === null ? null : rupees(c.capPaise) },
  over_limit: c.capPaise !== null && c.totalPaise > c.capPaise,
  issues: c.issues,
});
export type CartView = ReturnType<typeof cartView>;

export const viewCart = async (q: Queryable, user: User) => cartView(await loadCart(q, user));

async function resetIfEmpty(q: Queryable, userId: string) {
  await q.query(
    `UPDATE carts SET restaurant_id = NULL, extra_allergens = '{}', extra_diet = NULL, max_total_paise = NULL
     WHERE user_id = $1 AND NOT EXISTS (SELECT 1 FROM cart_items WHERE user_id = $1)`, [userId]);
}

export async function addToCart(db: Db, user: User, a: AddToCart): Promise<CartView> {
  const by = a.added_by ?? '';
  const mode = a.mode ?? 'add';
  let quantity = a.quantity ?? 1;
  const view = await db.tx(async (q) => {
    const cart = await lockCart(q, user.id);

    if (quantity === 0) {
      if (mode !== 'set') throw new AppError('BAD_QUANTITY', 'Use mode "set" with quantity 0 to remove a dish.');
      const gone = await q.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2 RETURNING dish_id', [user.id, a.dish_id]);
      if (!gone.length) throw new AppError('NOT_IN_CART', 'That dish is not in the cart.', 404);
      await resetIfEmpty(q, user.id);
      return cartView(await loadCart(q, user));
    }

    const [dish] = await q.query<Dish>('SELECT * FROM dishes WHERE id = $1', [a.dish_id]);
    if (!dish) throw new AppError('DISH_NOT_FOUND', `No dish with id "${a.dish_id}". Use a dish_id from search_restaurants or get_menu.`, 404);
    if (a.restaurant_id && a.restaurant_id !== dish.restaurant_id) {
      throw new AppError('WRONG_RESTAURANT', `Dish "${a.dish_id}" is not sold by restaurant "${a.restaurant_id}".`, 409);
    }
    const restaurant = await getRestaurant(q, user, dish.restaurant_id);

    // Limits only tighten: the profile always applies, and limits already on the cart stay.
    const extraDiet = a.diet || cart.extra_diet ? strictestDiet(a.diet, cart.extra_diet) : null;
    const extraAllergens = [...new Set([...cart.extra_allergens, ...canonicalAllergens(a.exclude_allergens ?? [])])];
    const violation = checkDish(dish, rulesFor(user, { diet: extraDiet, exclude_allergens: extraAllergens }));
    if (violation) {
      throw new AppError(violation.code, `${violation.message} It was not added. Offer a different dish; this can't be overridden.`, 409, { dish_id: dish.id });
    }
    if (!dish.is_available) throw new AppError('DISH_UNAVAILABLE', `"${dish.name}" is sold out.`, 409);
    if (!isOpen(restaurant)) throw new AppError('RESTAURANT_CLOSED', `${restaurant.name} is closed and can't take orders right now.`, 409);

    if (a.replace_dish_id) {
      const gone = await q.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2 RETURNING quantity', [user.id, a.replace_dish_id]);
      if (!gone.length) throw new AppError('NOT_IN_CART', 'The dish to replace is not in the cart.', 404);
      if (a.quantity === undefined) quantity = Math.min(MAX_QUANTITY, gone.reduce((s, g) => s + g.quantity, 0)); // a swap keeps the quantity
    }
    if (a.replace_cart) await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    const others = await q.query(
      'SELECT 1 FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id WHERE ci.user_id = $1 AND d.restaurant_id <> $2 LIMIT 1',
      [user.id, dish.restaurant_id]);
    if (others.length) {
      throw new AppError('RESTAURANT_CONFLICT', 'The cart has dishes from another restaurant, and one order is one restaurant. Ask the user, then retry with replace_cart: true.', 409);
    }

    const [current] = await q.query('SELECT quantity FROM cart_items WHERE user_id = $1 AND dish_id = $2 AND added_by = $3', [user.id, dish.id, by]);
    const next = mode === 'set' ? quantity : (current?.quantity ?? 0) + quantity;
    if (next > MAX_QUANTITY) throw new AppError('BAD_QUANTITY', `At most ${MAX_QUANTITY} of one dish per order.`);
    await q.query(
      `INSERT INTO cart_items (user_id, dish_id, added_by, quantity) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, dish_id, added_by) DO UPDATE SET quantity = $4`, [user.id, dish.id, by, next]);
    await q.query(
      `UPDATE carts SET restaurant_id = $2, extra_allergens = $3, extra_diet = $4,
         max_total_paise = coalesce($5::int, max_total_paise), updated_at = now() WHERE user_id = $1`,
      [user.id, dish.restaurant_id, extraAllergens, extraDiet, a.max_total ? Math.round(a.max_total * 100) : null]);
    return cartView(await loadCart(q, user));
  });
  publish(user.id, { type: 'cart_updated' });
  return view;
}

export async function clearCart(db: Db, user: User): Promise<CartView> {
  await db.tx(async (q) => {
    await lockCart(q, user.id);
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await resetIfEmpty(q, user.id);
  });
  publish(user.id, { type: 'cart_updated' });
  return viewCart(db, user);
}

import { randomBytes } from 'node:crypto';
import type { Db, Queryable } from '../db.ts';
import { AppError } from '../errors.ts';
import { getUser, type User } from './auth.ts';
import { addToCart, viewCart } from './cart.ts';
import { getMenu } from './catalogue.ts';
import { publish } from './events.ts';

/**
 * Group order: friends with the link add dishes to the host's cart, without an account.
 * They can only add and remove their own dishes. The host's diet and allergy rules apply to everyone,
 * and only the host can preview or place the order.
 */
export async function openGroup(db: Db, user: User): Promise<{ code: string }> {
  const cart = await viewCart(db, user);
  if (!cart.restaurant) throw new AppError('CART_EMPTY', 'Add one dish first, so friends know which restaurant to pick from.', 409);
  const [row] = await db.query(
    'UPDATE carts SET group_code = coalesce(group_code, $2) WHERE user_id = $1 RETURNING group_code',
    [user.id, randomBytes(9).toString('base64url')]);
  return { code: row.group_code };
}

async function hostOf(q: Queryable, code: string): Promise<User> {
  const [row] = await q.query('SELECT user_id FROM carts WHERE group_code = $1 AND restaurant_id IS NOT NULL', [code]);
  if (!row) throw new AppError('GROUP_NOT_FOUND', 'This group order has ended or the link is wrong.', 404);
  return getUser(q, row.user_id);
}

/** What a guest sees. The host's address, allergies and budget stay private. */
export async function groupView(db: Db, code: string) {
  const host = await hostOf(db, code);
  const cart = await viewCart(db, host);
  const menu = await getMenu(db, host, cart.restaurant!.restaurant_id, {});
  return {
    host: host.name.split(' ')[0],
    restaurant: cart.restaurant,
    items: cart.items.map(({ dish_id, name, quantity, unit_price, line_total, diet, added_by }) => ({ dish_id, name, quantity, unit_price, line_total, diet, added_by })),
    total: cart.total,
    menu: menu.dishes,
  };
}

export async function groupAdd(db: Db, code: string, guest: string, dishId: string, quantity: number) {
  const host = await hostOf(db, code);
  if (quantity === 0) {
    await db.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2 AND added_by = $3', [host.id, dishId, guest]);
    publish(host.id, { type: 'cart_updated' });
  } else {
    const restaurant_id = (await viewCart(db, host)).restaurant!.restaurant_id;
    await addToCart(db, host, { dish_id: dishId, restaurant_id, quantity, mode: 'set', added_by: guest });
  }
  return groupView(db, code);
}

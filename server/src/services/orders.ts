import { config } from '../config.ts';
import type { Db, Queryable, Row } from '../db.ts';
import { AppError } from '../errors.ts';
import { newId, type User } from './auth.ts';
import { cartView, loadCart, type CartState } from './cart.ts';
import { rupees } from './catalogue.ts';
import { publish } from './events.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];
const NEXT: Partial<Record<Status, Status>> = {
  PLACED: 'ACCEPTED', ACCEPTED: 'PREPARING', PREPARING: 'OUT_FOR_DELIVERY', OUT_FOR_DELIVERY: 'DELIVERED',
};
const CANCELLABLE: Status[] = ['PLACED', 'ACCEPTED'];

type Reason = { code: 'HIGH_VALUE' | 'OVER_BUDGET'; message: string };
/** Reasons this order needs the user to say yes a second time. */
function stepUpReasons(c: CartState): Reason[] {
  const out: Reason[] = [];
  if (c.totalPaise > config.highValueLimit * 100) out.push({ code: 'HIGH_VALUE', message: `The total ₹${rupees(c.totalPaise)} is above ₹${config.highValueLimit}.` });
  if (c.capPaise !== null && c.totalPaise > c.capPaise) out.push({ code: 'OVER_BUDGET', message: `The total ₹${rupees(c.totalPaise)} is above the spending limit of ₹${rupees(c.capPaise)}.` });
  return out;
}

/** Throws unless this exact cart could be ordered right now. */
function assertOrderable(c: CartState): void {
  if (!c.items.length) throw new AppError('CART_EMPTY', 'The cart is empty.', 409);
  if (c.issues.length) {
    throw new AppError(c.issues[0].code, c.issues.map((i) => i.message).join(' '), 409, { issues: c.issues });
  }
}

async function createConfirmation(q: Queryable, userId: string, c: CartState, stage: 1 | 2) {
  const id = newId('cnf');
  // Only the newest preview can be used.
  await q.query('DELETE FROM confirmations WHERE user_id = $1 AND used_at IS NULL', [userId]);
  const [row] = await q.query(
    `INSERT INTO confirmations (id, user_id, cart_hash, total_paise, stage, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + $6::int * interval '1 second') RETURNING expires_at`,
    [id, userId, c.hash, c.totalPaise, stage, config.confirmationTtlSeconds]);
  return { confirmation_id: id, expires_at: new Date(row.expires_at).toISOString() };
}

export async function previewOrder(db: Db, user: User) {
  return db.tx(async (q) => {
    const c = await loadCart(q, user, true);
    assertOrderable(c);
    const reasons = stepUpReasons(c);
    const cart = cartView(c);
    return {
      ...(await createConfirmation(q, user.id, c, 1)),
      restaurant: cart.restaurant!,
      items: cart.items,
      total: cart.total,
      delivery_eta_minutes: cart.delivery_eta_minutes!,
      delivery_address: user.address,
      payment_method: 'Cash on delivery',
      warnings: reasons,
      needs_second_confirmation: reasons.length > 0,
      next_step: 'Show this preview to the user and wait for an explicit yes. Only then call place_order.',
    };
  });
}

export async function placeOrder(db: Db, user: User, confirmationId: string) {
  // Outcomes that must be saved (a used-up first confirmation) are returned, not thrown, so they commit.
  const out = await db.tx(async (q): Promise<{ order: Row } | { stepUp: AppError }> => {
    const c = await loadCart(q, user, true);
    const [conf] = await q.query('SELECT * FROM confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE', [confirmationId, user.id]);
    if (!conf) throw new AppError('CONFIRMATION_INVALID', 'Unknown or replaced confirmation id. Call preview_order, show the preview, and wait for the user to say yes.', 409);
    if (conf.used_at) {
      throw new AppError('CONFIRMATION_USED', 'This confirmation id was already used.', 409, conf.order_id ? { order_id: conf.order_id } : {});
    }
    if (new Date(conf.expires_at).getTime() <= Date.now()) {
      throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Call preview_order again.', 409);
    }
    if (conf.cart_hash !== c.hash) {
      throw new AppError('CART_CHANGED', 'The cart, a price or the address changed after the preview. Call preview_order again and show the new preview.', 409);
    }
    assertOrderable(c);

    const reasons = stepUpReasons(c);
    if (reasons.length && conf.stage === 1) {
      const next = await createConfirmation(q, user.id, c, 2);
      return {
        stepUp: new AppError('SECOND_CONFIRMATION_REQUIRED',
          `Not placed yet. ${reasons.map((r) => r.message).join(' ')} Ask the user again, stating the total. If they say yes a second time, call place_order with the new confirmation_id.`,
          409, { ...next, total: rupees(c.totalPaise), reasons }),
      };
    }

    const id = newId('ord');
    const [order] = await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, status, total_paise, address, prep_minutes, travel_minutes, next_at)
       VALUES ($1,$2,$3,'PLACED',$4,$5,$6,$7, now() + $8::float8 * interval '1 second') RETURNING *`,
      [id, user.id, c.row.restaurant_id, c.totalPaise, user.address, c.prep, c.travel, config.sim.acceptSeconds]);
    for (const i of c.items) {
      await q.query('INSERT INTO order_items (order_id, dish_id, name, price_paise, quantity, added_by) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, i.id, i.name, i.price_paise, i.quantity, i.added_by]);
    }
    await q.query(`INSERT INTO order_events (order_id, status) VALUES ($1, 'PLACED')`, [id]);
    await q.query('UPDATE confirmations SET used_at = now(), order_id = $2 WHERE id = $1', [conf.id, id]);
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await q.query(`UPDATE carts SET restaurant_id = NULL, extra_allergens = '{}', extra_diet = NULL, max_total_paise = NULL, group_code = NULL WHERE user_id = $1`, [user.id]);
    return { order };
  });
  if ('stepUp' in out) throw out.stepUp;
  publish(user.id, { type: 'cart_updated' });
  const view = await trackOrder(db, user, out.order.id);
  publish(user.id, { type: 'order_status', order_id: view.order_id, status: view.status, restaurant: view.restaurant, at: view.placed_at });
  return view;
}

// ---------- lifecycle ----------
const stageSeconds = (status: Status, o: Row): number => {
  switch (status) {
    case 'PLACED': return config.sim.acceptSeconds;
    case 'ACCEPTED': return config.sim.startPreparingSeconds;
    case 'PREPARING': return o.prep_minutes * config.sim.secondsPerMinute;
    case 'OUT_FOR_DELIVERY': return Math.max(1, o.travel_minutes) * config.sim.secondsPerMinute;
    default: return 0;
  }
};

/**
 * Moves every due order forward. State lives in the database (next_at), so a restart or a sleeping
 * host catches up on the next tick, and SKIP LOCKED lets several instances run this safely.
 */
export async function advanceOrders(db: Db, orderId?: string): Promise<number> {
  const moved = await db.tx(async (q) => {
    const due = await q.query(
      `SELECT o.*, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.next_at IS NOT NULL AND o.next_at <= now() ${orderId ? 'AND o.id = $1' : ''}
       ORDER BY o.next_at LIMIT 200 FOR UPDATE OF o SKIP LOCKED`, orderId ? [orderId] : []);
    const events: { user: string; order_id: string; status: Status; restaurant: string; at: string }[] = [];
    for (const o of due) {
      let status = o.status as Status;
      let at = new Date(o.next_at);
      let next: Date | null = at;
      while (next && next.getTime() <= Date.now()) {
        at = next;
        status = NEXT[status]!;
        await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [o.id, status, at]);
        events.push({ user: o.user_id, order_id: o.id, status, restaurant: o.restaurant, at: at.toISOString() });
        next = NEXT[status] ? new Date(at.getTime() + stageSeconds(status, o) * 1000) : null;
      }
      await q.query('UPDATE orders SET status = $2, next_at = $3 WHERE id = $1', [o.id, status, next]);
    }
    return events;
  });
  for (const { user, ...e } of moved) publish(user, { type: 'order_status', ...e });
  return moved.length;
}

export function startSimulator(db: Db): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await advanceOrders(db); } catch (err) { console.error('[simulator]', err); } finally { busy = false; }
  }, config.sim.tickMs);
  timer.unref();
  return () => clearInterval(timer);
}

const ORDER_SQL = 'SELECT o.*, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = $1';

async function findOrder(q: Queryable, user: User, orderId?: string): Promise<Row> {
  const [o] = orderId
    ? await q.query(`${ORDER_SQL} AND o.id = $2`, [user.id, orderId])
    : await q.query(`${ORDER_SQL} ORDER BY o.placed_at DESC LIMIT 1`, [user.id]);
  if (!o) throw new AppError('ORDER_NOT_FOUND', orderId ? 'No such order for this user.' : 'This user has no orders yet.', 404);
  return o;
}

export async function trackOrder(db: Db, user: User, orderId?: string) {
  const found = await findOrder(db, user, orderId);
  await advanceOrders(db, found.id);
  const o = await findOrder(db, user, found.id);
  const items = await db.query('SELECT dish_id, name, quantity, price_paise, added_by FROM order_items WHERE order_id = $1', [o.id]);
  const events = await db.query('SELECT status, at FROM order_events WHERE order_id = $1', [o.id]);
  const status = o.status as Status;
  let remaining = 0;
  if (o.next_at) {
    remaining = Math.max(0, (new Date(o.next_at).getTime() - Date.now()) / 1000);
    for (let s = NEXT[status]; s && NEXT[s]; s = NEXT[s]) remaining += stageSeconds(s, o);
  }
  const eta = o.prep_minutes + o.travel_minutes;
  return {
    order_id: o.id as string,
    status,
    restaurant: o.restaurant as string,
    items: items.map((i) => ({ dish_id: i.dish_id as string, name: i.name as string, quantity: i.quantity as number, unit_price: rupees(i.price_paise), added_by: i.added_by as string })),
    total: rupees(o.total_paise),
    delivery_address: o.address as string,
    placed_at: new Date(o.placed_at).toISOString(),
    promised_eta_minutes: eta,
    minutes_remaining: Math.min(eta, Math.ceil(remaining / config.sim.secondsPerMinute)),
    can_cancel: CANCELLABLE.includes(status),
    timeline: events
      .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status))
      .map((e) => ({ status: e.status as Status, at: new Date(e.at).toISOString() })),
  };
}
export type OrderView = Awaited<ReturnType<typeof trackOrder>>;

export async function cancelOrder(db: Db, user: User, orderId?: string) {
  const o = await findOrder(db, user, orderId);
  await advanceOrders(db, o.id);
  const done = await db.tx(async (q) => {
    const rows = await q.query(
      `UPDATE orders SET status = 'CANCELLED', next_at = NULL WHERE id = $1 AND user_id = $2 AND status = ANY($3) RETURNING id`,
      [o.id, user.id, CANCELLABLE]);
    if (rows.length) await q.query(`INSERT INTO order_events (order_id, status) VALUES ($1, 'CANCELLED')`, [o.id]);
    return rows.length > 0;
  });
  const view = await trackOrder(db, user, o.id);
  if (!done) {
    throw new AppError('CANNOT_CANCEL', view.status === 'CANCELLED'
      ? 'This order is already cancelled.'
      : `This order is ${view.status.toLowerCase().replace(/_/g, ' ')}. Orders can only be cancelled before the kitchen starts preparing them.`, 409, { status: view.status });
  }
  publish(user.id, { type: 'order_status', order_id: view.order_id, status: 'CANCELLED', restaurant: view.restaurant, at: new Date().toISOString() });
  return view;
}

export async function listOrders(db: Db, user: User, limit = 20) {
  const rows = await db.query<{ id: string }>('SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2', [user.id, limit]);
  return Promise.all(rows.map((r) => trackOrder(db, user, r.id)));
}

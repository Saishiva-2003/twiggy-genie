import { useState } from 'react';
import { api, type Cart, type Order } from './api.ts';
import { DietMark, Progress, rupee } from './parts.tsx';

export function CartPanel({ cart, order, busy, onCart, onOrder, onReview }: { cart: Cart | null; order: Order | null; busy: boolean; onCart: (c: Cart) => void; onOrder: (o: Order) => void; onReview: () => void }) {
  const [note, setNote] = useState('');
  const run = async (fn: () => Promise<void>) => { setNote(''); try { await fn(); } catch (e) { setNote((e as Error).message); } };
  const set = (dish_id: string, quantity: number) => run(async () => onCart(await api<Cart>('/cart/items', 'POST', { dish_id, quantity, mode: 'set' })));
  const share = () => run(async () => {
    const { code } = await api<{ code: string }>('/group', 'POST', {});
    const link = `${location.origin}/g/${code}`;
    await navigator.clipboard?.writeText(link).then(() => setNote(`Link copied: ${link}`), () => setNote(link)) ?? setNote(link);
  });
  const live = order && !['DELIVERED', 'CANCELLED'].includes(order.status);
  return (
    <aside className="side" aria-label="Cart and orders">
      {order && (
        <section className="card order">
          <h2>{live ? `${order.minutes_remaining} min to go` : order.status === 'DELIVERED' ? 'Last order' : 'Order cancelled'}</h2>
          <p className="muted">{order.restaurant}, {order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}, {rupee(order.total)}</p>
          {order.status !== 'CANCELLED' && <Progress status={order.status} />}
          {order.can_cancel && <button className="link" onClick={() => run(async () => onOrder(await api<Order>(`/orders/${order.order_id}/cancel`, 'POST', {})))}>Cancel order</button>}
        </section>
      )}
      <section className="card cart">
        <h2>Your cart</h2>
        {!cart?.items.length ? <p className="muted">Nothing here yet. Ask Genie for a dish and it shows up here.</p> : (
          <>
            <p className="from">{cart.restaurant?.name}</p>
            <ul>
              {cart.items.map((i) => (
                <li key={i.dish_id + i.added_by}>
                  <DietMark diet={i.diet} />
                  <span className="name">{i.name}{i.added_by && <em> for {i.added_by}</em>}</span>
                  {i.added_by ? <span className="qty">{i.quantity}</span> : (
                    <span className="qty">
                      <button aria-label={`One less ${i.name}`} disabled={busy} onClick={() => void set(i.dish_id, i.quantity - 1)}>−</button>
                      {i.quantity}
                      <button aria-label={`One more ${i.name}`} disabled={busy || i.quantity >= 20} onClick={() => void set(i.dish_id, i.quantity + 1)}>+</button>
                    </span>
                  )}
                  <b>{rupee(i.line_total)}</b>
                </li>
              ))}
            </ul>
            <p className="total"><span>Total</span><b>{rupee(cart.total)}</b></p>
            <p className="muted">About {cart.delivery_eta_minutes} min</p>
            {cart.over_limit && <p className="warn">Over your {rupee(cart.limits.spending_limit!)} limit.</p>}
            {cart.issues.map((x) => <p key={x.message} className="error">{x.message}</p>)}
            <button className="primary" disabled={busy} onClick={onReview}>Review order</button>
            <button className="ghost" onClick={() => void share()}>Invite friends to add dishes</button>
          </>
        )}
        {note && (cart?.items.length || !note.includes('/g/')) && <p className="note" role="status">{note}</p>}
        <p className="rules">Always applied: {cart?.limits.diet ?? ''}{cart?.limits.allergens_avoided.length ? `, no ${cart.limits.allergens_avoided.join(', ').replace(/_/g, ' ')}` : ''}</p>
      </section>
    </aside>
  );
}

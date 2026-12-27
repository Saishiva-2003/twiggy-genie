import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, chat, type Cart, type Order, type Preview, type User } from './api.ts';
import { CartPanel } from './CartPanel.tsx';
import { DietMark, Logo, rupee, statusLine } from './parts.tsx';
import { ProfileDialog } from './ProfileDialog.tsx';
import { speak, useSpeech } from './speech.ts';

interface Call { id: string; name: string; args: Record<string, unknown>; ok?: boolean; summary?: string; ms?: number }
interface Msg { key: number; who: 'user' | 'genie' | 'update'; text: string; calls: Call[]; preview?: Preview; notice?: string; error?: boolean }
interface Suggestions { label: string; prompts: string[]; usual: { restaurant: string } | null }

const TOOL_LABEL: Record<string, string> = {
  search_restaurants: 'Searched restaurants', get_menu: 'Read the menu', add_to_cart: 'Changed the cart', view_cart: 'Checked the cart',
  preview_order: 'Made the bill', place_order: 'Placed the order', track_order: 'Checked the order', cancel_order: 'Cancelled the order',
};
let nextKey = 1;

export function Home({ user, onUser }: { user: User; onUser: (u: User | null) => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [tips, setTips] = useState<Suggestions | null>(null);
  const [profile, setProfile] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const conversation = useRef<string | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);

  const add = (m: Partial<Msg> & Pick<Msg, 'who'>): number => {
    const key = nextKey++;
    setMsgs((all) => [...all, { key, text: '', calls: [], ...m }]);
    return key;
  };
  const loadCart = useCallback(() => { api<Cart>('/cart').then(setCart, () => {}); }, []);
  const loadOrder = useCallback(() => { api<{ orders: Order[] }>('/orders').then((r) => setOrder(r.orders[0] ?? null), () => {}); }, []);

  useEffect(() => {
    loadCart();
    loadOrder();
    api<Suggestions>('/suggestions').then(setTips, () => {});
    const live = new EventSource('/api/events');
    live.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'cart_updated') loadCart();
      if (e.type === 'order_status') {
        loadOrder();
        if (statusLine[e.status]) add({ who: 'update', text: `${e.restaurant} ${statusLine[e.status]}` });
      }
    };
    return () => live.close();
  }, [loadCart, loadOrder]);
  // Keeps "minutes left" moving between status changes.
  const active = order && !['DELIVERED', 'CANCELLED'].includes(order.status);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(loadOrder, 5000);
    return () => clearInterval(t);
  }, [active, loadOrder]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs, busy]);

  async function send(message: string, spoken = false) {
    const clean = message.trim();
    if (!clean || busy) return;
    setText('');
    setBusy(true);
    setMsgs((all) => all.map((m) => ({ ...m, preview: undefined }))); // an old bill can't be approved
    add({ who: 'user', text: clean });
    const key = add({ who: 'genie' });
    const patch = (f: (m: Msg) => Msg) => setMsgs((all) => all.map((m) => (m.key === key ? f(m) : m)));
    let said = '';
    try {
      await chat(clean, conversation.current, (e) => {
        if (e.type === 'conversation') conversation.current = e.id;
        if (e.type === 'delta') { said += e.text; patch((m) => ({ ...m, text: m.text + e.text })); }
        if (e.type === 'reset') { said = e.text; patch((m) => ({ ...m, text: e.text })); }
        if (e.type === 'tool_call') patch((m) => ({ ...m, calls: [...m.calls, { id: e.id, name: e.name, args: e.args }] }));
        if (e.type === 'tool_result') patch((m) => ({ ...m, calls: m.calls.map((c) => (c.id === e.id ? { ...c, ok: e.ok, summary: e.summary, ms: e.ms } : c)) }));
        if (e.type === 'preview') patch((m) => ({ ...m, preview: e.preview }));
        if (e.type === 'notice') patch((m) => ({ ...m, notice: e.text }));
        if (e.type === 'error') patch((m) => ({ ...m, text: e.message, error: true }));
        if (e.type === 'order') setOrder(e.order);
      });
      if (spoken) speak(said);
    } catch (err) {
      patch((m) => ({ ...m, text: (err as Error).message, error: true }));
    }
    setBusy(false);
    loadCart();
  }
  const speech = useSpeech((heard) => void send(heard, true));

  const prompts = tips ? [...(tips.usual ? [`My usual from ${tips.usual.restaurant}`] : []), ...tips.prompts] : [];
  return (
    <div className={`home ${cartOpen ? 'show-cart' : ''}`}>
      <header className="top">
        <Logo />
        <p className="where"><strong>{user.city}</strong><span>{user.address}</span></p>
        <button className="ghost cart-toggle" onClick={() => setCartOpen(!cartOpen)} aria-expanded={cartOpen}>{cartOpen ? 'Chat' : `Cart${cart?.item_count ? ` (${cart.item_count})` : ''}`}</button>
        <button className="ghost" onClick={() => setProfile(true)}>Profile</button>
      </header>

      <main className="chat">
        <div className="log" role="log" aria-live="polite">
          {!msgs.length && (
            <section className="welcome">
              <h1>{tips?.label ?? 'Hello'}, {user.name.split(' ')[0]}. What are we eating?</h1>
              <ul className="starters">{prompts.map((p) => <li key={p}><button onClick={() => void send(p)}>{p}</button></li>)}</ul>
            </section>
          )}
          {msgs.map((m, i) => (
            <article key={m.key} className={`msg ${m.who}${m.error ? ' failed' : ''}`}>
              {m.calls.length > 0 && <Trace calls={m.calls} />}
              {m.notice && <p className="notice">{m.notice}</p>}
              {m.text ? <p className="say">{m.text}</p> : m.who === 'genie' && <p className="typing" aria-label="Genie is working"><i /><i /><i /></p>}
              {m.preview && !busy && i >= msgs.length - 1 - msgs.slice(i + 1).filter((x) => x.who === 'update').length && <Bill preview={m.preview} onYes={() => void send('yes')} />}
            </article>
          ))}
          <div ref={end} />
        </div>
        <form className="composer" onSubmit={(e: FormEvent) => { e.preventDefault(); void send(text); }}>
          <label className="sr" htmlFor="msg">Message Genie</label>
          <input id="msg" value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} autoComplete="off" autoFocus placeholder={speech.listening ? 'Listening…' : 'Something spicy under ₹300, no peanuts'} />
          {speech.supported && (
            <button type="button" className={`ghost mic ${speech.listening ? 'on' : ''}`} onClick={speech.toggle} aria-pressed={speech.listening} aria-label={speech.listening ? 'Stop listening' : 'Speak your order'}>
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" /></svg>
            </button>
          )}
          <button className="primary" disabled={busy || !text.trim()}>Send</button>
        </form>
      </main>

      <CartPanel cart={cart} order={order} busy={busy} onCart={setCart} onOrder={setOrder} onReview={() => { setCartOpen(false); void send('show my cart'); }} />
      {profile && <ProfileDialog user={user} onUser={(u) => { onUser(u); loadCart(); }} onClose={() => setProfile(false)} />}
    </div>
  );
}

function Trace({ calls }: { calls: Call[] }) {
  return (
    <details className="trace">
      <summary>{calls.length} step{calls.length > 1 ? 's' : ''}: {calls.at(-1)!.ok === false ? 'Stopped by a check' : (TOOL_LABEL[calls.at(-1)!.name] ?? calls.at(-1)!.name)}{calls.some((c) => c.ok === undefined) ? '…' : ''}</summary>
      <ol>
        {calls.map((c) => (
          <li key={c.id} className={c.ok === false ? 'bad' : ''}>
            <b>{c.name}</b>{c.ms !== undefined && <span className="ms">{c.ms} ms</span>}
            {Object.keys(c.args).length > 0 && <span className="args">{Object.entries(c.args).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`).join(' · ')}</span>}
            <span>{c.summary ?? 'Working…'}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

function Bill({ preview: p, onYes }: { preview: Preview; onYes: () => void }) {
  return (
    <section className="bill" aria-label="Order preview">
      <h3>{p.restaurant.name}</h3>
      <ul>{p.items.map((i) => <li key={i.dish_id + i.added_by}><DietMark diet={i.diet} /><span>{i.quantity} × {i.name}{i.added_by && <em> for {i.added_by}</em>}</span><b>{rupee(i.line_total)}</b></li>)}</ul>
      <p className="total"><span>Total, all included</span><b>{rupee(p.total)}</b></p>
      <p className="muted">About {p.delivery_eta_minutes} min to {p.delivery_address}. {p.payment_method}.</p>
      {p.warnings.map((w) => <p key={w.message} className="warn">{w.message} You'll be asked twice.</p>)}
      <button className="primary" onClick={onYes}>Yes, place this order</button>
    </section>
  );
}

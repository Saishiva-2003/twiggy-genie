import { useCallback, useEffect, useState } from 'react';
import { api, type Group } from './api.ts';
import { DietMark, Logo, rupee } from './parts.tsx';

/** What a friend sees after opening a shared link. No account needed. */
export function GroupPage({ code }: { code: string }) {
  const [group, setGroup] = useState<Group | null>(null);
  const [name, setName] = useState('');
  const [joined, setJoined] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => { api<Group>(`/group/${code}`).then((g) => { setGroup(g); }, (e) => { setGroup(null); setError(e.message); }); }, [code]);
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [load]);
  const set = async (dish_id: string, quantity: number) => {
    setError('');
    try { setGroup(await api<Group>(`/group/${code}/items`, 'POST', { guest: name.trim(), dish_id, quantity })); } catch (e) { setError((e as Error).message); }
  };
  if (!group) return <main className="group"><Logo />{error && <p className="error">{error}</p>}</main>;
  const mine = (id: string) => group.items.find((i) => i.dish_id === id && i.added_by === name.trim())?.quantity ?? 0;
  return (
    <main className="group">
      <header><Logo /><h1>{group.host} is ordering from {group.restaurant.name}</h1><p>Add what you want. {group.host} checks the bill and places the order. Only dishes that fit {group.host}'s diet and allergy rules are listed.</p></header>
      {!joined ? (
        <form className="card" onSubmit={(e) => { e.preventDefault(); if (name.trim()) setJoined(true); }}>
          <label>Your name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={30} autoFocus /></label>
          <button className="primary">Join the order</button>
        </form>
      ) : (
        <div className="group-cols">
          <ul className="menu card">
            {group.menu.map((d) => (
              <li key={d.dish_id}><DietMark diet={d.diet} /><span className="name">{d.name}<small>{d.spice === 'none' ? 'not spicy' : d.spice}</small></span><b>{rupee(d.price)}</b>
                <span className="qty"><button aria-label={`One less ${d.name}`} disabled={!mine(d.dish_id)} onClick={() => void set(d.dish_id, mine(d.dish_id) - 1)}>−</button>{mine(d.dish_id)}<button aria-label={`One more ${d.name}`} disabled={mine(d.dish_id) >= 5} onClick={() => void set(d.dish_id, mine(d.dish_id) + 1)}>+</button></span>
              </li>
            ))}
          </ul>
          <section className="card cart">
            <h2>Group cart</h2>
            <ul>{group.items.map((i) => <li key={i.dish_id + i.added_by}><DietMark diet={i.diet} /><span className="name">{i.quantity} × {i.name}<em> for {i.added_by || group.host}</em></span><b>{rupee(i.line_total)}</b></li>)}</ul>
            <p className="total"><span>Total</span><b>{rupee(group.total)}</b></p>
            {error && <p className="error" role="alert">{error}</p>}
          </section>
        </div>
      )}
    </main>
  );
}

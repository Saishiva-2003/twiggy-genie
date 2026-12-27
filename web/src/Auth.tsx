import { useEffect, useState, type FormEvent } from 'react';
import { api, type User } from './api.ts';
import { Logo } from './parts.tsx';

const ALLERGENS = ['peanut', 'tree nut', 'dairy', 'gluten', 'egg', 'soy', 'fish', 'shellfish', 'sesame', 'mustard'];
const canonical = (a: string) => a.replace(' ', '_');

export function ProfileFields({ user }: { user?: User }) {
  const [cities, setCities] = useState<string[]>(user ? [user.city] : []);
  useEffect(() => { api<{ cities: string[] }>('/cities').then((r) => setCities(r.cities), () => {}); }, []);
  const other = user?.allergens.filter((a) => !ALLERGENS.map(canonical).includes(a)).join(', ');
  return (
    <>
      <label>Delivery address<input name="address" required minLength={3} defaultValue={user?.address} autoComplete="street-address" placeholder="Flat, street, area" /></label>
      <div className="two">
        <label>City<select name="city" key={cities.length} defaultValue={user?.city ?? cities[0]}>{cities.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Usual budget per order (₹)<input name="budget" type="number" min={50} max={100000} step="any" defaultValue={user ? (user.budget ?? '') : 500} /></label>
      </div>
      <fieldset>
        <legend>I eat</legend>
        <div className="pills">
          {[['veg', 'Vegetarian'], ['jain', 'Jain'], ['eggetarian', 'Veg and egg'], ['nonveg', 'Everything']].map(([v, l]) => (
            <label key={v} className="pill"><input type="radio" name="diet" value={v} defaultChecked={(user?.diet ?? 'veg') === v} />{l}</label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Never give me</legend>
        <div className="pills">
          {ALLERGENS.map((a) => <label key={a} className="pill"><input type="checkbox" name="allergens" value={a} defaultChecked={user?.allergens.includes(canonical(a))} />{a}</label>)}
        </div>
        <label className="sub">Anything else<input name="other" defaultValue={other} placeholder="mushroom, kiwi" /></label>
      </fieldset>
    </>
  );
}
export function readProfile(form: HTMLFormElement) {
  const f = new FormData(form);
  return {
    address: f.get('address'), city: f.get('city'), diet: f.get('diet'), budget: Number(f.get('budget')) || null,
    allergens: [...f.getAll('allergens').map(String), ...String(f.get('other') ?? '').split(',').map((s) => s.trim()).filter(Boolean)],
  };
}

export function AuthPage({ onUser }: { onUser: (u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const f = new FormData(e.currentTarget);
    const base = { email: f.get('email'), password: f.get('password') };
    try {
      const body = mode === 'login' ? base : { ...base, name: f.get('name'), ...readProfile(e.currentTarget) };
      onUser((await api<{ user: User }>(`/auth/${mode}`, 'POST', body)).user);
    } catch (err) { setError((err as Error).message); setBusy(false); }
  }
  return (
    <main className="auth">
      <header>
        <Logo />
        <h1>Say what you feel like eating.</h1>
        <p>Genie finds it, checks it against your diet and allergies, and shows you the bill before anything is ordered.</p>
      </header>
      <form onSubmit={submit} className="card">
        <h2>{mode === 'login' ? 'Log in' : 'Create your account'}</h2>
        {mode === 'signup' && <label>Name<input name="name" required autoComplete="name" /></label>}
        <div className="two">
          <label>Email<input name="email" type="email" required autoComplete="email" /></label>
          <label>Password<input name="password" type="password" required minLength={mode === 'signup' ? 8 : undefined} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} /></label>
        </div>
        {mode === 'signup' && <ProfileFields />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{mode === 'login' ? 'Log in' : 'Create account'}</button>
        <button type="button" className="link" onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setError(''); }}>
          {mode === 'login' ? 'New here? Create an account' : 'Already have an account? Log in'}
        </button>
      </form>
    </main>
  );
}

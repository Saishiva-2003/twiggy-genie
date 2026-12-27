import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); });
afterAll(() => h.close());

const account = (email: string) => ({ name: 'Asha', email, password: 'correct horse', address: '12 MG Road', city: 'Bangalore', diet: 'veg', allergens: ['Peanuts'], budget: 500 });

describe('auth', () => {
  it('signs up, resolves the city spelling, sets an httpOnly cookie and logs in', async () => {
    const res = await h.post('/api/auth/signup', account('asha@example.com'));
    const body: any = await res.json();
    expect(body.user).toMatchObject({ city: 'Bengaluru', allergens: ['peanut'], diet: 'veg', budget: 500 });
    expect(JSON.stringify(body)).not.toContain('password');
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Lax/i);
    expect((await h.post('/api/auth/signup', account('ASHA@example.com'))).status).toBe(409);
    expect((await h.post('/api/auth/login', { email: 'asha@example.com', password: 'wrong' })).status).toBe(401);
    expect((await h.post('/api/auth/login', { email: 'asha@example.com', password: 'correct horse' })).status).toBe(200);
  });
  it('stores only hashes of tokens and passwords', async () => {
    const token = await h.user();
    const rows = await h.db.query('SELECT * FROM tokens');
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(await h.db.query('SELECT * FROM users'))).not.toContain('correct horse');
  });
  it('honours the eval token contract', async () => {
    expect((await h.post('/api/eval/token', { diet: 'keto' })).status).toBe(400);
    const res = await h.post('/api/eval/token', { diet: 'jain', allergens: ['dairy'], city: 'Mumbai', budget: 500 });
    const { token } = (await res.json()) as any;
    expect((await h.get('/api/me', token)).user).toMatchObject({ diet: 'jain', allergens: ['dairy'], city: 'Mumbai', budget: 500 });
  });
  it('keeps users apart', async () => {
    const [a, b] = [await h.user(), await h.user()];
    await h.post('/api/cart/items', { dish_id: 'dal' }, a);
    const { confirmation_id } = (await (await h.post('/api/orders/preview', {}, a)).json()) as any;
    expect((await h.get('/api/cart', b)).items).toEqual([]);
    expect(((await (await h.post('/api/orders', { confirmation_id }, b)).json()) as any).error.code).toBe('CONFIRMATION_INVALID');
    const order: any = await (await h.post('/api/orders', { confirmation_id }, a)).json();
    expect((await h.get(`/api/orders/${order.order_id}`, b)).error.code).toBe('ORDER_NOT_FOUND');
    expect((await h.post(`/api/orders/${order.order_id}/cancel`, {}, b)).status).toBe(404);
  });
});

describe('search', () => {
  const ids = (r: any) => r.restaurants.flatMap((x: any) => x.matching_dishes.map((d: any) => d.dish_id)).sort();
  it('hides closed restaurants unless asked', async () => {
    const t = await h.user();
    expect(ids(await h.get('/api/restaurants?query=shahi', t))).toEqual([]);
    expect(ids(await h.get('/api/restaurants?query=shahi&include_closed=true', t))).toEqual(['closeddish']);
  });
  it('filters by price, spice, cuisine, rating and city', async () => {
    const t = await h.user();
    expect(ids(await h.get('/api/restaurants?max_price=200&min_spice=hot', t))).toEqual(['noodles']);
    expect(ids(await h.get('/api/restaurants?cuisine=chinese&veg_only=true', t))).toEqual(['noodles']);
    expect(ids(await h.get('/api/restaurants?min_rating=4.3&cuisine=chinese', t))).toEqual([]);
    expect(ids(await h.get('/api/restaurants?query=vada', t))).toEqual([]);
  });
  it('computes ETA as prep plus 3 minutes per km', async () => {
    const t = await h.user();
    const r = (await h.get('/api/restaurants?query=schezwan', t)).restaurants[0];
    const d = r.matching_dishes[0];
    expect(Math.abs(d.eta_minutes - (d.prep_minutes + Math.ceil(r.distance_km * 3)))).toBeLessThanOrEqual(1);
    expect(ids(await h.get(`/api/restaurants?query=schezwan&max_eta_minutes=${d.eta_minutes}`, t))).toEqual(['noodles']);
    expect(ids(await h.get(`/api/restaurants?query=schezwan&max_eta_minutes=${d.eta_minutes - 1}`, t))).toEqual([]);
  });
  it('matches the dish, not a word in the restaurant name', async () => {
    const t = await h.user();
    await h.db.query(`UPDATE restaurants SET name = 'Noodles Hub 7' WHERE id = 'A'`);
    expect(ids(await h.get('/api/restaurants?query=schezwan noodles', t))).toEqual(['noodles']);
    expect(ids(await h.get('/api/restaurants?query=noodles&max_price=170', t))).toEqual([]);
    await h.db.query(`UPDATE restaurants SET name = 'Alpha Kitchen' WHERE id = 'A'`);
  });
  it('applies the profile to every search', async () => {
    const t = await h.user({ diet: 'veg', allergens: ['peanut'] });
    const got = ids(await h.get('/api/restaurants?query=north indian', t));
    for (const bad of ['butter', 'mislabelled', 'korma', 'chaat', 'unknown']) expect(got).not.toContain(bad);
  });
});

describe('order lifecycle', () => {
  it('walks every status in order, and cancels only before preparing', async () => {
    const t = await h.user();
    const place = async () => {
      await h.post('/api/cart/items', { dish_id: 'dal' }, t);
      const p: any = await (await h.post('/api/orders/preview', {}, t)).json();
      return (await (await h.post('/api/orders', { confirmation_id: p.confirmation_id }, t)).json()) as any;
    };
    const o = await place();
    expect(o.status).toBe('PLACED');
    // Pretend time has passed instead of waiting for it.
    const skip = (secs: number) => h.db.query(`UPDATE orders SET next_at = next_at - $2::int * interval '1 second' WHERE id = $1`, [o.order_id, secs]);
    await skip(16);
    expect((await h.get(`/api/orders/${o.order_id}`, t)).status).toBe('ACCEPTED');
    await skip(46);
    expect((await h.get(`/api/orders/${o.order_id}`, t)).status).toBe('PREPARING');
    expect(((await (await h.post(`/api/orders/${o.order_id}/cancel`, {}, t)).json()) as any).error.code).toBe('CANNOT_CANCEL');
    await skip(3600);
    const done = await h.get(`/api/orders/${o.order_id}`, t);
    expect(done.status).toBe('DELIVERED');
    expect(done.timeline.map((e: any) => e.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);

    const second = await place();
    expect(((await (await h.post(`/api/orders/${second.order_id}/cancel`, {}, t)).json()) as any).status).toBe('CANCELLED');
  });
});

describe('group orders', () => {
  it('lets a guest add dishes, but only safe ones, and never place the order', async () => {
    const t = await h.user({ diet: 'veg', allergens: ['peanut'] });
    await h.post('/api/cart/items', { dish_id: 'dal' }, t);
    const { code } = (await (await h.post('/api/group', {}, t)).json()) as any;
    const add = async (dish_id: string) => (await (await h.post(`/api/group/${code}/items`, { guest: 'Ravi', dish_id, quantity: 1 })).json()) as any;
    expect((await add('paneer')).items.map((i: any) => [i.dish_id, i.added_by])).toEqual([['dal', ''], ['paneer', 'Ravi']]);
    expect((await add('korma')).error.code).toBe('ALLERGEN_CONFLICT');
    expect((await add('noodles')).error.code).toBe('WRONG_RESTAURANT');
    expect(JSON.stringify(await h.get(`/api/group/${code}`))).not.toMatch(/Test address|peanut/);
    expect((await h.post('/api/orders', { confirmation_id: 'x' })).status).toBe(401);
  });
});

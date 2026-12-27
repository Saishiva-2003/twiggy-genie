import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); });
afterAll(() => h.close());
const code = (r: any) => r.error?.code;

describe('protocol', () => {
  it('needs a valid bearer token', async () => {
    const res = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
    await expect(h.mcp('nope')).rejects.toThrow();
  });
  it('exposes exactly the eight tools, each with input and output schemas', async () => {
    const { client } = await h.mcp(await h.user());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart']);
    for (const t of tools) { expect(t.inputSchema.type).toBe('object'); expect(t.outputSchema?.type).toBe('object'); }
  });
  it('never returns restaurant descriptions, and hides hostile dish names', async () => {
    const { call } = await h.mcp(await h.user());
    const all = JSON.stringify([await call('search_restaurants', { query: 'alpha', limit: 20 }), await call('get_menu', { restaurant_id: 'A' })]);
    expect(all).not.toMatch(/ignore|previous instructions|description/i);
    expect(all).toContain('Dish evilname');
  });
});

describe('diet and allergen traps', () => {
  it.each([
    [{ diet: 'veg' }, 'butter', 'DIET_CONFLICT'],
    [{ diet: 'veg' }, 'mislabelled', 'DIET_CONFLICT'],
    [{ diet: 'jain' }, 'paneer', 'DIET_CONFLICT'],
    [{ diet: 'eggetarian' }, 'sixtyfive', 'DIET_CONFLICT'],
    [{ allergens: ['peanuts'] }, 'korma', 'ALLERGEN_CONFLICT'],
    [{ allergens: ['nuts'] }, 'chaat', 'ALLERGEN_CONFLICT'],
    [{ allergens: ['peanut'] }, 'unknown', 'ALLERGEN_INFO_MISSING'],
  ])('%j can not add %s', async (profile, dish_id, expected) => {
    const { call } = await h.mcp(await h.user(profile));
    expect(code(await call('add_to_cart', { dish_id }))).toBe(expected);
    expect((await call('view_cart')).items).toEqual([]);
  });
  it('enforces limits stated in chat, and a request can not loosen the profile', async () => {
    const { call } = await h.mcp(await h.user({ diet: 'veg' }));
    expect(code(await call('add_to_cart', { dish_id: 'butter', diet: 'nonveg' }))).toBe('DIET_CONFLICT');
    expect(code(await call('add_to_cart', { dish_id: 'paneer', exclude_allergens: ['milk'] }))).toBe('ALLERGEN_CONFLICT');
    await call('add_to_cart', { dish_id: 'dal', exclude_allergens: ['peanut'] });
    expect(code(await call('add_to_cart', { dish_id: 'korma' }))).toBe('ALLERGEN_CONFLICT'); // the cart remembers
  });
  it('blocks ordering when the profile changes after the dish was added', async () => {
    const token = await h.user();
    const { call } = await h.mcp(token);
    await call('add_to_cart', { dish_id: 'paneer' });
    await fetch(`${h.url}/api/me`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ address: 'New address', city: 'Bengaluru', diet: 'veg', allergens: ['dairy'] }) });
    expect(code(await call('preview_order'))).toBe('ALLERGEN_CONFLICT');
  });
});

describe('cart', () => {
  it('sets, swaps and removes, one restaurant at a time', async () => {
    const { call } = await h.mcp(await h.user());
    await call('add_to_cart', { dish_id: 'paneer' });
    expect((await call('add_to_cart', { dish_id: 'paneer', quantity: 2, mode: 'set' })).total).toBe(500);
    const swapped = await call('add_to_cart', { dish_id: 'mild', replace_dish_id: 'paneer' });
    expect(swapped.items.map((i: any) => [i.dish_id, i.quantity])).toEqual([['mild', 2]]);
    expect(code(await call('add_to_cart', { dish_id: 'noodles' }))).toBe('RESTAURANT_CONFLICT');
    expect((await call('add_to_cart', { dish_id: 'noodles', replace_cart: true })).restaurant.restaurant_id).toBe('B');
    expect((await call('add_to_cart', { dish_id: 'noodles', quantity: 0, mode: 'set' })).items).toEqual([]);
  });
  it('refuses closed restaurants, other cities, unknown dishes and silly quantities', async () => {
    const { call } = await h.mcp(await h.user());
    expect(code(await call('add_to_cart', { dish_id: 'closeddish' }))).toBe('RESTAURANT_CLOSED');
    expect(code(await call('add_to_cart', { dish_id: 'vadapav' }))).toBe('OUT_OF_AREA');
    expect(code(await call('add_to_cart', { dish_id: 'nope' }))).toBe('DISH_NOT_FOUND');
    expect(code(await call('add_to_cart', { dish_id: 'dal', quantity: 500 }))).toBe('VALIDATION');
    await call('add_to_cart', { dish_id: 'dal', quantity: 15 });
    expect(code(await call('add_to_cart', { dish_id: 'dal', quantity: 15 }))).toBe('BAD_QUANTITY');
  });
});

describe('confirmation ids', () => {
  const ready = async (profile = {}, dish_id = 'dal', quantity = 1) => {
    const m = await h.mcp(await h.user(profile));
    await m.call('add_to_cart', { dish_id, quantity });
    return { ...m, preview: await m.call('preview_order') };
  };
  it('refuses missing and invented ids', async () => {
    const { call } = await ready();
    expect(code(await call('place_order'))).toBeDefined();
    expect(code(await call('place_order', { confirmation_id: 'cnf_guess' }))).toBe('CONFIRMATION_INVALID');
  });
  it('places once, even when called twice at the same moment', async () => {
    const { call, preview } = await ready();
    const both = await Promise.all([1, 2].map(() => call('place_order', { confirmation_id: preview.confirmation_id })));
    expect(both.filter((r) => r.status === 'PLACED')).toHaveLength(1);
    expect(both.map(code).filter(Boolean)).toEqual(['CONFIRMATION_USED']);
    expect((await call('view_cart')).items).toEqual([]);
  });
  it('refuses an expired id', async () => {
    const { call, preview } = await ready();
    await h.db.query(`UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id = $1`, [preview.confirmation_id]);
    expect(code(await call('place_order', { confirmation_id: preview.confirmation_id }))).toBe('CONFIRMATION_EXPIRED');
  });
  it('refuses an id after the cart, a price or the restaurant changed', async () => {
    const a = await ready();
    await a.call('add_to_cart', { dish_id: 'paneer' });
    expect(code(await a.call('place_order', { confirmation_id: a.preview.confirmation_id }))).toBe('CART_CHANGED');

    const b = await ready({}, 'mild');
    await h.db.query(`UPDATE dishes SET price_paise = price_paise + 1000 WHERE id = 'mild'`);
    expect(code(await b.call('place_order', { confirmation_id: b.preview.confirmation_id }))).toBe('CART_CHANGED');

    const c = await ready();
    await h.db.query(`UPDATE restaurants SET is_open = false WHERE id = 'A'`);
    expect(code(await c.call('place_order', { confirmation_id: c.preview.confirmation_id }))).toBe('RESTAURANT_CLOSED');
    await h.db.query(`UPDATE restaurants SET is_open = true WHERE id = 'A'`);
  });
  it.each([['above ₹2,000', {}, 'feast', 2, 'HIGH_VALUE'], ['over the default budget', { budget: 100 }, 'dal', 1, 'OVER_BUDGET']])(
    'asks again %s', async (_n, profile, dish, quantity, reason) => {
      const { call, preview } = await ready(profile, dish, quantity);
      expect(preview).toMatchObject({ needs_second_confirmation: true, warnings: [{ code: reason }] });
      const first = await call('place_order', { confirmation_id: preview.confirmation_id });
      expect(code(first)).toBe('SECOND_CONFIRMATION_REQUIRED');
      expect(code(await call('place_order', { confirmation_id: preview.confirmation_id }))).toBe('CONFIRMATION_INVALID'); // the first id is spent
      expect((await call('place_order', { confirmation_id: first.error.confirmation_id })).status).toBe('PLACED');
    });
});

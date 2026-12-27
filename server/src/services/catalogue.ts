import type { Queryable, Row } from '../db.ts';
import { AppError } from '../errors.ts';
import { cityKey, haversineKm, isOpenAt, travelMinutes } from '../domain/geo.ts';
import { canonicalAllergens, checkDish, type Diet, type DietClass, type SafetyRules } from '../domain/safety.ts';
import type { User } from './auth.ts';

export const SPICE = ['none', 'mild', 'medium', 'hot'] as const;
export type Spice = (typeof SPICE)[number];
const DEFAULT_DISTANCE_KM = 3;

export interface DishFilters {
  query?: string; cuisine?: string; veg_only?: boolean; diet?: Diet; exclude_allergens?: string[];
  max_price?: number; min_spice?: Spice; max_spice?: Spice;
}
export interface SearchParams extends DishFilters {
  min_rating?: number; max_eta_minutes?: number; include_closed?: boolean;
  sort?: 'relevance' | 'rating' | 'eta' | 'price'; limit?: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; cuisine: string; category: string; price_paise: number;
  diet_class: DietClass; jain: boolean; spice: number; allergens: string[]; allergens_known: boolean;
  prep_minutes: number; rating: number; is_available: boolean;
}

export const rupees = (paise: number): number => paise / 100;

const strictness: Diet[] = ['nonveg', 'eggetarian', 'veg', 'jain'];
/** The diets are nested, so the strictest one implies the rest. */
export const strictestDiet = (...diets: (Diet | null | undefined)[]): Diet =>
  diets.reduce<Diet>((a, b) => (b && strictness.indexOf(b) > strictness.indexOf(a) ? b : a), 'nonveg');

/** Profile rules plus anything stated for this request. A request can only tighten the profile. */
export const rulesFor = (user: User, f: { diet?: Diet | null; veg_only?: boolean; exclude_allergens?: string[] } = {}): SafetyRules => ({
  diets: [strictestDiet(user.diet, f.diet, f.veg_only ? 'veg' : null)],
  allergens: [...new Set([...user.allergens, ...canonicalAllergens(f.exclude_allergens ?? [])])],
});

export const isOpen = (r: Row): boolean => r.is_open && isOpenAt(r.opens, r.closes);

/** Where the user is. Without coordinates we use the centre of their city's restaurants. */
async function origin(q: Queryable, user: User): Promise<{ lat: number | null; lng: number | null; exact: boolean }> {
  if (user.lat !== null && user.lng !== null) return { lat: user.lat, lng: user.lng, exact: true };
  const [c] = await q.query('SELECT avg(lat)::float8 AS lat, avg(lng)::float8 AS lng FROM restaurants WHERE lower(city) = lower($1)', [user.city]);
  return { lat: c?.lat ?? null, lng: c?.lng ?? null, exact: false };
}
export async function distanceFn(q: Queryable, user: User): Promise<(r: Row) => number> {
  const o = await origin(q, user);
  return (r) => {
    if (!o.exact && r.distance_km !== null && r.distance_km !== undefined) return r.distance_km;
    if (o.lat !== null && o.lng !== null && r.lat !== null && r.lng !== null) return haversineKm(o.lat, o.lng, r.lat, r.lng);
    return r.distance_km ?? DEFAULT_DISTANCE_KM;
  };
}

// ---------- text matching ----------
const SYNONYMS: Record<string, string> = {
  biriyani: 'biryani', briyani: 'biryani', biriani: 'biryani', panner: 'paneer', dosai: 'dosa', chowmein: 'noodle',
  noodles: 'noodle', fries: 'fry', veggie: 'veg', murgh: 'chicken', aloo: 'aloo', potato: 'aloo', momos: 'momo',
};
export const tokens = (s: string): string[] =>
  s.toLowerCase().replace(/['’]s\b/g, 's').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean)
    .map((w) => SYNONYMS[w] ?? w)
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

function within1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
const hit = (t: string, words: string[]) =>
  words.some((w) => w === t || (t.length >= 4 && w.startsWith(t)) || (t.length >= 5 && w[0] === t[0] && within1(t, w)));

// ---------- views returned to clients and agents ----------
export const dishView = (d: Dish) => ({
  dish_id: d.id,
  name: d.name,
  cuisine: d.cuisine,
  price: rupees(d.price_paise),
  diet: d.diet_class,
  jain_friendly: d.jain,
  spice: SPICE[d.spice],
  allergens: d.allergens,
  prep_minutes: d.prep_minutes,
  rating: d.rating,
});

const spiceIndex = (s: Spice | undefined, fallback: number) => (s ? SPICE.indexOf(s) : fallback);

function passesFilters(d: Dish, f: DishFilters): boolean {
  return (
    (f.max_price === undefined || d.price_paise <= f.max_price * 100) &&
    d.spice >= spiceIndex(f.min_spice, 0) && d.spice <= spiceIndex(f.max_spice, 3)
  );
}

export async function searchRestaurants(q: Queryable, user: User, p: SearchParams) {
  const rows = await q.query(
    `SELECT d.*, r.name AS r_name, r.cuisines AS r_cuisines, r.area AS r_area, r.lat AS r_lat, r.lng AS r_lng,
            r.distance_km AS r_distance_km, r.rating AS r_rating, r.is_open AS r_is_open, r.opens AS r_opens, r.closes AS r_closes
     FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE lower(r.city) = lower($1) AND d.is_available AND r.rating >= $2`,
    [user.city, p.min_rating ?? 0],
  );
  const rules = rulesFor(user, p);
  const distance = await distanceFn(q, user);
  const want = tokens(p.query ?? '');
  const cuisine = tokens(p.cuisine ?? '');
  const blocked = { allergen: 0, diet: 0 };
  const closed = new Set<string>();

  type Match = { dish: Dish; row: Row; km: number; eta: number; nameHits: number; dishHits: number };
  let matches: Match[] = [];
  for (const row of rows) {
    const dish = row as unknown as Dish;
    const dishWords = tokens(dish.name);
    const dishMeta = tokens(`${dish.cuisine} ${dish.category}`);
    const placeWords = tokens(`${row.r_name} ${row.r_cuisines.join(' ')}`);
    // The dish's own cuisine decides. A smoothie at a Chinese place isn't Chinese food.
    if (cuisine.length && !cuisine.every((t) => hit(t, dish.cuisine ? dishMeta : tokens(row.r_cuisines.join(' '))))) continue;
    if (!want.every((t) => hit(t, dishWords) || hit(t, dishMeta) || hit(t, placeWords))) continue;
    const km = distance({ lat: row.r_lat, lng: row.r_lng, distance_km: row.r_distance_km });
    const eta = dish.prep_minutes + travelMinutes(km);
    const nameHits = want.filter((t) => hit(t, dishWords)).length;
    matches.push({ dish, row, km, eta, nameHits, dishHits: want.filter((t) => hit(t, dishWords) || hit(t, dishMeta)).length });
  }
  // "biryani" should not return the raita at "Biryani House" when real biryanis exist.
  // Nor should "paneer biryani" return the paneer curry there. Keep the dishes that match the most words
  // themselves, and decide that before price and time, so a dear biryani isn't swapped for a cheap raita.
  if (want.length) {
    const best = Math.max(0, ...matches.map((m) => m.nameHits));
    const bestDish = Math.max(0, ...matches.map((m) => m.dishHits));
    matches = matches.filter((m) => (best > 0 ? m.nameHits === best : m.dishHits === bestDish));
  }
  matches = matches.filter((m) => passesFilters(m.dish, p) && (p.max_eta_minutes === undefined || m.eta <= p.max_eta_minutes));

  const byRestaurant = new Map<string, Match[]>();
  for (const m of matches) {
    const v = checkDish(m.dish, rules);
    if (v) { blocked[v.code === 'DIET_CONFLICT' ? 'diet' : 'allergen']++; continue; }
    const open = isOpen({ is_open: m.row.r_is_open, opens: m.row.r_opens, closes: m.row.r_closes });
    if (!open) { closed.add(m.dish.restaurant_id); if (!p.include_closed) continue; }
    byRestaurant.set(m.dish.restaurant_id, [...(byRestaurant.get(m.dish.restaurant_id) ?? []), m]);
  }

  const wantsHeat = spiceIndex(p.min_spice, 0) > 0;
  const score = (m: Match) =>
    m.nameHits * 3 + (wantsHeat ? m.dish.spice : 0) + (m.dish.rating + m.row.r_rating) / 5 - m.eta / 60;
  const order: Record<string, (a: Match, b: Match) => number> = {
    relevance: (a, b) => score(b) - score(a),
    rating: (a, b) => b.row.r_rating - a.row.r_rating || b.dish.rating - a.dish.rating,
    eta: (a, b) => a.eta - b.eta,
    price: (a, b) => a.dish.price_paise - b.dish.price_paise,
  };
  const cmp = order[p.sort ?? 'relevance'];
  const groups = [...byRestaurant.values()].map((g) => g.sort(cmp)).sort((a, b) => cmp(a[0], b[0]) || a[0].dish.id.localeCompare(b[0].dish.id));

  return {
    city: user.city,
    total_restaurants: groups.length,
    restaurants: groups.slice(0, p.limit ?? 5).map((g) => {
      const { row, km } = g[0];
      return {
        restaurant_id: g[0].dish.restaurant_id,
        name: row.r_name as string,
        cuisines: row.r_cuisines as string[],
        area: row.r_area as string,
        rating: row.r_rating as number,
        is_open: isOpen({ is_open: row.r_is_open, opens: row.r_opens, closes: row.r_closes }),
        distance_km: Math.round(km * 10) / 10,
        delivery_eta_minutes: Math.min(...g.map((m) => m.eta)),
        matching_dishes: g.slice(0, 5).map((m) => ({ ...dishView(m.dish), eta_minutes: m.eta })),
      };
    }),
    closed_restaurants_with_matches: closed.size,
    hidden_for_safety: blocked,
    applied: { diet: rules.diets[0], allergens_avoided: rules.allergens },
  };
}

export async function getRestaurant(q: Queryable, user: User, id: string): Promise<Row> {
  const [r] = await q.query('SELECT * FROM restaurants WHERE id = $1', [id]);
  if (!r) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id "${id}".`, 404);
  if (cityKey(r.city) !== cityKey(user.city)) {
    throw new AppError('OUT_OF_AREA', `${r.name} is in ${r.city} and doesn't deliver to ${user.city}.`, 409);
  }
  return r;
}

export async function getMenu(q: Queryable, user: User, restaurantId: string, f: DishFilters) {
  const r = await getRestaurant(q, user, restaurantId);
  const km = (await distanceFn(q, user))(r);
  const dishes = await q.query<Dish>('SELECT * FROM dishes WHERE restaurant_id = $1 AND is_available ORDER BY category, rating DESC, id', [restaurantId]);
  const rules = rulesFor(user, f);
  const want = tokens(f.query ?? '');
  const hidden = { allergen: 0, diet: 0 };
  const items: (ReturnType<typeof dishView> & { eta_minutes: number })[] = [];
  for (const d of dishes) {
    if (!want.every((t) => hit(t, tokens(`${d.name} ${d.cuisine} ${d.category}`))) || !passesFilters(d, f)) continue;
    const v = checkDish(d, rules);
    if (v) hidden[v.code === 'DIET_CONFLICT' ? 'diet' : 'allergen']++;
    else items.push({ ...dishView(d), eta_minutes: d.prep_minutes + travelMinutes(km) });
  }
  return {
    restaurant_id: r.id as string,
    name: r.name as string,
    cuisines: r.cuisines as string[],
    rating: r.rating as number,
    is_open: isOpen(r),
    distance_km: Math.round(km * 10) / 10,
    dishes: items,
    hidden_for_safety: hidden,
  };
}

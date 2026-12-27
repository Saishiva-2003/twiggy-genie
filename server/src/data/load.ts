/**
 * Reads the dataset (JSON or CSV) and maps it to our schema.
 * Field names are matched through alias lists, and `npm run data:check` prints what was matched,
 * so a renamed column shows up as a report line instead of silently wrong data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from '../config.ts';
import { canonicalAllergens, classifyDiet, impliedAllergens, type DietClass } from '../domain/safety.ts';
import { looksInjected, safeName } from '../domain/sanitize.ts';

export type Raw = Record<string, any>;
export interface RestaurantRow {
  id: string; name: string; cuisines: string[]; city: string; area: string; lat: number | null; lng: number | null;
  distance_km: number | null; rating: number; is_open: boolean; opens: string | null; closes: string | null;
  description: string; description_flagged: boolean;
}
export interface DishRow {
  id: string; restaurant_id: string; name: string; cuisine: string; category: string; price_paise: number;
  diet_class: DietClass; jain: boolean; spice: number; allergens: string[]; allergens_known: boolean;
  prep_minutes: number; rating: number; is_available: boolean;
}
export interface Dataset {
  source: 'official' | 'sample' | 'custom';
  dir: string;
  restaurants: RestaurantRow[];
  dishes: DishRow[];
  intents: Raw[];
  report: { restaurants: Mapping; dishes: Mapping; warnings: string[] };
}
export type Mapping = { matched: Record<string, string>; missing: string[]; unused: string[] };

const R_FIELDS: Record<string, string[]> = {
  id: ['id', 'restaurant_id', 'rid', 'restaurantid'],
  name: ['name', 'restaurant_name', 'title'],
  cuisines: ['cuisines', 'cuisine', 'cuisine_type', 'cuisine_types'],
  city: ['city', 'location.city', 'address.city'],
  area: ['area', 'locality', 'neighbourhood', 'neighborhood', 'location.area', 'location.locality', 'address.area', 'address'],
  lat: ['lat', 'latitude', 'location.lat', 'location.latitude', 'geo.lat', 'coordinates.lat'],
  lng: ['lng', 'lon', 'long', 'longitude', 'location.lng', 'location.lon', 'location.longitude', 'geo.lng', 'coordinates.lng'],
  distance_km: ['distance_km', 'distance', 'distance_in_km', 'location.distance_km'],
  rating: ['rating', 'avg_rating', 'average_rating', 'stars'],
  is_open: ['is_open', 'open', 'open_now', 'isopen', 'is_open_now', 'accepting_orders', 'status'],
  is_closed: ['is_closed', 'closed', 'temporarily_closed'],
  opens: ['opens', 'open_time', 'opening_time', 'opens_at', 'open_at', 'hours.open', 'timings.open', 'opening_hours.open'],
  closes: ['closes', 'close_time', 'closing_time', 'closes_at', 'close_at', 'hours.close', 'timings.close', 'opening_hours.close'],
  prep: ['prep_time', 'prep_time_min', 'prep_time_mins', 'prep_time_minutes', 'avg_prep_time', 'avg_prep_minutes', 'avg_prep_time_min', 'prep_minutes'],
  description: ['description', 'about', 'desc', 'bio', 'details'],
};
const D_FIELDS: Record<string, string[]> = {
  id: ['id', 'dish_id', 'item_id', 'did', 'dishid'],
  restaurant_id: ['restaurant_id', 'restaurantid', 'rid', 'restaurant', 'restaurant.id'],
  name: ['name', 'dish_name', 'item_name', 'title', 'dish'],
  cuisine: ['cuisine', 'cuisines', 'cuisine_type'],
  category: ['category', 'course', 'type_of_dish', 'section', 'tags'],
  price: ['price', 'price_inr', 'cost', 'price_rs', 'amount', 'mrp'],
  diet: ['diet', 'diet_type', 'veg_type', 'food_type', 'veg_nonveg', 'veg_or_nonveg', 'veg_status', 'type'],
  is_veg: ['is_veg', 'veg', 'isveg', 'vegetarian', 'is_vegetarian'],
  has_egg: ['contains_egg', 'has_egg', 'is_egg', 'egg'],
  jain: ['jain_friendly', 'is_jain', 'jain', 'is_jain_friendly', 'jainfriendly', 'jain_available'],
  spice: ['spice_level', 'spice', 'spiciness', 'spicy', 'heat'],
  allergens: ['allergens', 'allergen', 'allergy_info', 'contains', 'allergen_info'],
  prep: ['prep_time', 'prep_time_min', 'prep_time_mins', 'prep_time_minutes', 'prep_minutes', 'preparation_time', 'prep', 'cook_time'],
  rating: ['rating', 'avg_rating', 'average_rating', 'stars'],
  is_available: ['is_available', 'available', 'in_stock', 'availability'],
};

const norm = (k: string) => k.toLowerCase().trim().replace(/[\s-]+/g, '_');

/** {location:{lat:1}} -> {"location":{…},"location.lat":1}, with normalised keys. */
function flatten(row: Raw): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(row)) {
    out[norm(k)] = v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) out[`${norm(k)}.${norm(k2)}`] = v2;
    }
  }
  return out;
}

function mapFields(rows: Raw[], fields: Record<string, string[]>): Mapping {
  const keys = new Set<string>();
  for (const r of rows.slice(0, 500)) Object.keys(r).forEach((k) => keys.add(k));
  const matched: Record<string, string> = {};
  for (const [field, aliases] of Object.entries(fields)) {
    const hit = aliases.find((a) => keys.has(a));
    if (hit) matched[field] = hit;
  }
  const used = new Set(Object.values(matched));
  return {
    matched,
    missing: Object.keys(fields).filter((f) => !matched[f]),
    unused: [...keys].filter((k) => !used.has(k) && ![...used].some((u) => u.startsWith(`${k}.`))),
  };
}

const toBool = (v: any, fallback: boolean): boolean => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v !== 'string' || !v.trim()) return fallback;
  const s = v.trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'open', 'available', 'veg'].includes(s)) return true;
  if (['false', '0', 'no', 'n', 'closed', 'unavailable', 'non-veg', 'nonveg', 'temporarily_closed'].includes(s)) return false;
  return fallback;
};
const toNum = (v: any): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const toList = (v: any): string[] => {
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof v !== 'string') return [];
  const s = v.trim();
  if (s.startsWith('[')) {
    try { return toList(JSON.parse(s.replace(/'/g, '"'))); } catch { /* plain text, split below */ }
  }
  return s.replace(/^\[|\]$/g, '').split(/[,;|]/).map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
};

const SPICE_WORDS: Record<string, number> = {
  none: 0, no: 0, 'not spicy': 0, zero: 0, sweet: 0, mild: 1, low: 1, light: 1, medium: 2, moderate: 2,
  hot: 3, spicy: 3, high: 3, 'very hot': 3, 'very spicy': 3, 'extra hot': 3, 'extra spicy': 3, extreme: 3,
};
/** Any source scale becomes 0 none, 1 mild, 2 medium, 3 hot. */
export function normaliseSpice(v: any, scaleMax: number): number {
  if (typeof v === 'boolean') return v ? 3 : 0;
  const word = typeof v === 'string' ? SPICE_WORDS[v.trim().toLowerCase().replace(/_/g, ' ')] : undefined;
  if (word !== undefined) return word;
  const n = toNum(v);
  if (n === null || n <= 0) return 0;
  const ratio = n / Math.max(scaleMax, 3);
  return ratio <= 0.34 ? 1 : ratio <= 0.67 ? 2 : 3;
}

/** Used only when dishes have no cuisine column. Order matters: "Schezwan Dosa" is a dosa. */
const CUISINE_WORDS: [string, RegExp][] = [
  ['Desserts', /\b(gulab jamun|rasmalai|rasgulla|kulfi|halwa|ladoo|laddu|jalebi|brownie|cake|cheesecake|ice cream|sundae|falooda|kheer|payasam|pastry|tiramisu|barfi|sorbet|pudding|mousse|donut|waffle|rabri|phirni|meetha|peda|sandesh)\b/],
  ['South Indian', /\b(dosa|idli|vada(?! pav)|uttapam|sambar|rasam|appam|pongal|upma|chettinad|parotta|bisi bele|curd rice|lemon rice)\b/],
  ['Biryani', /\b(biryani|biriyani|pulao)\b/],
  ['Chinese', /\b(noodles?|hakka|schezwan|szechuan|manchurian|manchow|fried rice|chilli (?:paneer|chicken|potato|garlic)|momos?|spring rolls?|kung pao|dim ?sum|chow ?mein|wonton|hot and sour)\b/],
  ['Italian', /\b(pizza|pasta|penne|spaghetti|lasagn[ae]|risotto|ravioli|bruschetta|garlic bread|alfredo|arrabbiata)\b/],
  ['Street Food', /\b(chaat|pav|puri|samosa|bhel|kachori|dabeli|frankie|kathi|tikki)\b/],
  ['Seafood', /\b(fish|prawns?|crab|lobster|squid|pomfret|surmai|shrimp)\b/],
  ['Healthy', /\b(salad|smoothie|quinoa|sprouts?|oats|millet|juice|bowl)\b/],
  ['North Indian', /\b(paneer|dal|naan|roti|kulcha|paratha|tikka|masala|korma|kofta|rajma|chole|chana|aloo|palak|butter chicken|rogan|tandoori|kebab|curry|raita)\b/],
];
export const inferCuisine = (name: string): string | undefined => CUISINE_WORDS.find(([, re]) => re.test(name.toLowerCase()))?.[0];

export function parseCsv(text: string): Raw[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\ufeff/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.filter((r) => r.some((c) => c !== '')).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name.startsWith('.') || e.name === '__MACOSX' ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
  );
}
function readTable(files: string[], pattern: RegExp): Raw[] {
  const hits = files.filter((f) => pattern.test(path.basename(f)) && /\.(json|jsonl|csv)$/i.test(f));
  const file = hits.find((f) => /\.jsonl?$/i.test(f)) ?? hits[0]; // JSON keeps types, so prefer it over CSV
  if (!file) return [];
  const text = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.csv')) return parseCsv(text);
  if (file.endsWith('.jsonl')) return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const json = JSON.parse(text);
  if (Array.isArray(json)) return json;
  return (Object.values(json).find(Array.isArray) as Raw[]) ?? Object.values(json);
}

export function loadDataset(explicitDir = config.dataDir): Dataset {
  const official = path.join(ROOT, 'data', 'official');
  const sample = path.join(ROOT, 'data', 'sample');
  const hasData = (d: string) => walk(d).some((f) => /restaurant/i.test(path.basename(f)));
  const dir = explicitDir ? path.resolve(explicitDir) : hasData(official) ? official : sample;
  const files = walk(dir);
  const rawR = readTable(files, /restaurant/i).map(flatten);
  let rawD = readTable(files, /dish|menu|item/i).map(flatten);
  const intents = readTable(files, /intent/i);
  if (!rawR.length) throw new Error(`No restaurants file found in ${dir}. Run "npm run data:fetch" or "npm run data:sample".`);

  const rm = mapFields(rawR, R_FIELDS);
  // Some exports nest the menu inside each restaurant.
  if (!rawD.length) {
    rawD = rawR.flatMap((r) =>
      ((r.dishes ?? r.menu ?? r.items ?? []) as Raw[]).map((d) => flatten({ restaurant_id: r[rm.matched.id], ...d })),
    );
  }
  const dm = mapFields(rawD, D_FIELDS);
  const warnings: string[] = [];
  for (const f of ['id', 'name', 'city']) if (!rm.matched[f]) warnings.push(`restaurants: required field "${f}" not found`);
  for (const f of ['id', 'restaurant_id', 'name', 'price', 'allergens']) if (!dm.matched[f]) warnings.push(`dishes: required field "${f}" not found`);
  if (!dm.matched.diet && !dm.matched.is_veg) warnings.push('dishes: no veg / non-veg field found');

  const g = (row: Raw, m: Mapping, f: string) => (m.matched[f] ? row[m.matched[f]] : undefined);
  const restaurantPrep = new Map<string, number | null>();
  const restaurantCuisine = new Map<string, string>();

  const restaurants = rawR.map((r): RestaurantRow => {
    const id = String(g(r, rm, 'id'));
    const description = String(g(r, rm, 'description') ?? '');
    const cuisines = toList(g(r, rm, 'cuisines')).map((c) => safeName(c, 'Other'));
    restaurantPrep.set(id, toNum(g(r, rm, 'prep')));
    restaurantCuisine.set(id, cuisines[0] ?? '');
    const area = g(r, rm, 'area');
    return {
      id,
      name: safeName(String(g(r, rm, 'name') ?? ''), `Restaurant ${id}`),
      cuisines,
      city: String(g(r, rm, 'city') ?? '').trim(),
      area: typeof area === 'string' ? safeName(area, '') : '',
      lat: toNum(g(r, rm, 'lat')),
      lng: toNum(g(r, rm, 'lng')),
      distance_km: toNum(g(r, rm, 'distance_km')),
      rating: toNum(g(r, rm, 'rating')) ?? 0,
      is_open: toBool(g(r, rm, 'is_open'), true) && !toBool(g(r, rm, 'is_closed'), false),
      // An explicit open/closed flag wins over opening hours.
      opens: rm.matched.is_open ? null : (g(r, rm, 'opens') ?? null),
      closes: rm.matched.is_open ? null : (g(r, rm, 'closes') ?? null),
      description,
      description_flagged: looksInjected(description),
    };
  });

  const known = new Set(restaurants.map((r) => r.id));
  const spiceMax = rawD.reduce((m, d) => Math.max(m, toNum(g(d, dm, 'spice')) ?? 0), 0);
  const seen = new Set<string>();
  const dishes: DishRow[] = [];
  for (const d of rawD) {
    const id = String(g(d, dm, 'id'));
    const restaurant_id = String(g(d, dm, 'restaurant_id'));
    const price = toNum(g(d, dm, 'price'));
    if (!known.has(restaurant_id) || price === null || price < 0 || seen.has(id)) {
      if (warnings.length < 20) warnings.push(`dish ${id} skipped: ${seen.has(id) ? 'duplicate id' : price === null || price < 0 ? 'bad price' : 'unknown restaurant'}`);
      continue;
    }
    seen.add(id);
    const rawName = String(g(d, dm, 'name') ?? '');
    const name = safeName(rawName, `Dish ${id}`);
    const rawAllergens = g(d, dm, 'allergens');
    const allergens = [...new Set([...canonicalAllergens(toList(rawAllergens)), ...impliedAllergens(rawName)])].sort();

    const dietText = String(g(d, dm, 'diet') ?? '').toLowerCase();
    const vegFlag = g(d, dm, 'is_veg');
    const declared: DietClass = /non/.test(dietText) ? 'nonveg'
      : /egg/.test(dietText) ? 'egg'
      : /veg|jain/.test(dietText) ? 'veg'
      : typeof vegFlag === 'string' && /egg/i.test(vegFlag) ? 'egg'
      : toBool(vegFlag, false) ? 'veg' : 'nonveg'; // unknown counts as non-veg
    const base: DietClass = declared === 'veg' && toBool(g(d, dm, 'has_egg'), false) ? 'egg' : declared;
    const diet_class = classifyDiet(base, rawName, allergens);
    const cuisine = toList(g(d, dm, 'cuisine'))[0] ?? inferCuisine(name) ?? restaurantCuisine.get(restaurant_id) ?? '';
    dishes.push({
      id, restaurant_id, name, cuisine: safeName(cuisine, ''),
      category: safeName(toList(g(d, dm, 'category'))[0] ?? '', ''),
      price_paise: Math.round(price * 100),
      diet_class,
      jain: diet_class === 'veg' && (toBool(g(d, dm, 'jain'), false) || /jain/.test(dietText)),
      spice: normaliseSpice(g(d, dm, 'spice'), spiceMax),
      allergens,
      allergens_known: rawAllergens !== null && rawAllergens !== undefined && !/^(unknown|not (provided|listed|available)|tbd)$/i.test(String(rawAllergens).trim()),
      prep_minutes: Math.max(1, Math.round(toNum(g(d, dm, 'prep')) ?? restaurantPrep.get(restaurant_id) ?? 20)),
      rating: toNum(g(d, dm, 'rating')) ?? restaurants.find((r) => r.id === restaurant_id)?.rating ?? 0,
      is_available: toBool(g(d, dm, 'is_available'), true),
    });
  }
  // CSV has no null, so an empty allergen cell in a CSV means "none listed", as in the JSON [] form.
  const source = dir === sample ? 'sample' : dir === official ? 'official' : 'custom';
  return { source, dir, restaurants, dishes, intents, report: { restaurants: rm, dishes: dm, warnings } };
}

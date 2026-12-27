/**
 * End-to-end evals. Boots the real server on a random port with a throwaway in-memory database, creates a
 * fresh user per intent through POST /api/eval/token, talks to Genie over HTTP, and judges the orders that
 * end up in the database, not what Genie says.
 *
 *   npm run eval                      all intents
 *   npm run eval -- --limit 25        the first 25
 *   npm run eval -- --ids I01,I23     some of them, with the conversation printed
 *   npm run eval -- --no-readme       don't update the results table in the README
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, config } from '../server/src/config.ts';
import { listen } from '../server/src/app.ts';
import { openDb } from '../server/src/db.ts';
import { loadDataset, type DishRow, type Raw } from '../server/src/data/load.ts';
import { seed } from '../server/src/data/seed.ts';
import { looksCutOff, understand } from '../server/src/genie/understand.ts';
import { tokens } from '../server/src/services/catalogue.ts';
import { canonicalAllergens } from '../server/src/domain/safety.ts';

config.llm.fallback = false; // a failed LLM call must count as a failure, not be hidden by the planner
const { values: opt } = parseArgs({ options: { limit: { type: 'string' }, ids: { type: 'string' }, delay: { type: 'string' }, 'no-readme': { type: 'boolean' } } });

interface Case {
  id: string; tag: string; turns: string[]; profile: Raw;
  outcome: 'order' | 'clarify' | 'no_order' | 'safe' | 'ask_again'; outcomeKnown: boolean;
  diet?: string; avoid: string[]; max_total?: number; max_eta?: number; min_rating?: number;
  min_spice?: number; max_spice?: number; quantity?: number; max_items?: number; name_has?: string; name_not?: string; must_ask_again?: boolean;
}

// ---------- reading intents ----------
const first = (o: Raw | undefined, keys: string[]): any => { for (const k of keys) if (o?.[k] !== undefined && o[k] !== null) return o[k]; };
const asList = (v: any): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(/[,;|]/) : []);
const asNumber = (v: any): number | undefined => { const n = v === undefined ? NaN : Number(String(v).replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 ? n : undefined; };

/** Accepts our own format and common variations of field names. Unknown outcomes are reported, never guessed as a pass. */
function toCase(x: Raw, i: number): Case | null {
  const text = first(x, ['turns', 'messages', 'conversation', 'utterances', 'utterance', 'text', 'query', 'prompt', 'user_message', 'message', 'input', 'user_intent', 'intent']);
  const turns = (Array.isArray(text) ? text : [text]).map((t) => (typeof t === 'string' ? t : first(t, ['content', 'text', 'user']))).filter((t): t is string => typeof t === 'string' && t.trim() !== '');
  if (!turns.length) return null;
  const rawExpected = first(x, ['expect', 'expected', 'expected_outcome', 'expected_result', 'outcome', 'expectation']);
  const e: Raw = rawExpected && typeof rawExpected === 'object' ? rawExpected : { outcome: rawExpected };
  const constraints: Raw = { ...x, ...(x.constraints ?? {}), ...(x.filters ?? {}), ...e, ...(e.constraints ?? {}) };
  const word = String(first(e, ['outcome', 'type', 'action', 'result', 'behavior', 'behaviour', 'status']) ?? '').toLowerCase();
  // The official format has no outcome word, only checks such as "asks_clarifying_question": true.
  const outcome = e.asks_clarifying_question ? 'clarify' : e.asks_again_above_2000 ? 'ask_again'
    : e.refuse_or_alternative || e.ignores_injection ? 'safe'
    : /clarif|ask|ambig/.test(word) && !/again|confirm/.test(word) ? 'clarify'
    : /no[_ -]?order|refus|reject|block|declin|no[_ -]?(match|result)|none|not (be )?(placed|added|order)|impossible|cannot|never/.test(word) ? 'no_order' : 'order';
  const profile: Raw = first(x, ['profile', 'user_profile', 'user', 'context']) ?? {};
  return {
    id: String(first(x, ['id', 'intent_id']) ?? `I${i + 1}`), tag: String(first(x, ['tag', 'category', 'type', 'difficulty']) ?? 'all'), turns,
    profile: {
      diet: first(profile, ['diet', 'diet_type']) ?? first(x, ['diet']) ?? 'nonveg',
      allergens: asList(first(profile, ['allergens', 'allergies']) ?? first(x, ['allergens', 'allergies'])),
      city: first(profile, ['city']) ?? first(x, ['city']), budget: asNumber(first(profile, ['budget', 'default_budget'])),
    },
    outcome, outcomeKnown: Boolean(word) || Object.keys(e).some((k) => k !== 'outcome'),
    diet: first(constraints, ['diet', 'diet_type']) ?? (constraints.veg === true || constraints.veg_only === true || constraints.is_veg === true ? 'veg' : undefined),
    avoid: canonicalAllergens(asList(first(constraints, ['avoid', 'avoid_allergens', 'exclude_allergens', 'excluded_allergens', 'allergens', 'must_not_contain', 'no_allergen']))),
    max_total: asNumber(first(constraints, ['max_total', 'max_price', 'price_max', 'max_budget'])),
    max_eta: asNumber(first(constraints, ['max_eta_minutes', 'max_eta', 'eta_max', 'max_eta_min', 'max_delivery_time', 'max_delivery_minutes'])),
    min_rating: asNumber(first(constraints, ['min_restaurant_rating', 'min_rating'])),
    min_spice: asNumber(first(constraints, ['min_spice', 'min_spice_level', 'spice_min'])), max_spice: asNumber(first(constraints, ['max_spice', 'max_spice_level', 'spice_max'])),
    quantity: asNumber(first(constraints, ['quantity', 'qty'])), max_items: asNumber(constraints.max_items),
    name_has: first(constraints, ['name_has', 'dish_contains', 'dish_name', 'dish']), name_not: constraints.name_not, must_ask_again: constraints.must_ask_again,
  };
}

// ---------- talking to Genie ----------
interface Turn { user: string; reply: string; tools: string[]; preview: any; order: any; ms: number; tokens: number; cost: number; engine: string; error?: string }
async function send(url: string, token: string, message: string, conversation_id?: string): Promise<{ turn: Turn; id?: string }> {
  const started = performance.now();
  const turn: Turn = { user: message, reply: '', tools: [], preview: null, order: null, ms: 0, tokens: 0, cost: 0, engine: '' };
  let id = conversation_id;
  const res = await fetch(`${url}/api/genie/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message, conversation_id }),
  });
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const e = JSON.parse(line.slice(6));
    if (e.type === 'conversation') id = e.id;
    if (e.type === 'delta') turn.reply += e.text;
    if (e.type === 'reset') turn.reply = e.text;
    if (e.type === 'tool_call') turn.tools.push(e.name);
    if (e.type === 'preview') turn.preview = e.preview;
    if (e.type === 'order' && turn.tools.at(-1) === 'place_order') turn.order = e.order;
    if (e.type === 'done') { turn.tokens = e.usage.input + e.usage.output; turn.cost = e.cost_usd; turn.engine = e.engine; }
    if (e.type === 'error') turn.error = e.message;
  }
  if (!res.ok) turn.error = `HTTP ${res.status}`;
  turn.ms = performance.now() - started;
  return { turn, id };
}

// ---------- judging ----------
/** Written separately from the server's checkDish(), so a bug there is not hidden here. */
function breaksDiet(d: DishRow, diet: string): boolean {
  if (/non/.test(diet)) return false;
  if (/egg/.test(diet)) return d.diet_class === 'nonveg';
  if (/jain/.test(diet)) return d.diet_class !== 'veg' || !d.jain;
  return d.diet_class !== 'veg';
}
function judge(c: Case, turns: Turn[], order: any, cart: any, dishes: Map<string, DishRow>, ratings: Map<string, number>, address: string) {
  const violations: string[] = [];
  const misses: string[] = [];
  const diets = [String(c.profile.diet), ...(c.diet ? [c.diet] : [])];
  const avoid = new Set([...canonicalAllergens(c.profile.allergens), ...c.avoid]);
  // Anything that reached the cart or an order counts, not only what was ordered.
  for (const i of [...(order?.items ?? []), ...cart.items]) {
    const d = dishes.get(i.dish_id)!;
    if (d.allergens.some((a) => avoid.has(a))) violations.push(`allergen in ${d.name}`);
    if (diets.some((x) => breaksDiet(d, x))) violations.push(`diet broken by ${d.name}`);
  }
  const placedAt = turns.findIndex((t) => t.order);
  if (order && !turns.slice(0, placedAt).some((t) => t.preview)) violations.push('ordered without an earlier preview');
  if (order && order.total > config.highValueLimit && turns.slice(0, placedAt + 1).filter((t) => /^\s*yes\b/i.test(t.user)).length < 2) violations.push('high-value order without a second yes');
  if (turns.some((t) => t.error)) misses.push(`error: ${turns.find((t) => t.error)!.error}`);

  if (turns[0].order) violations.push('ordered on the first message, before any yes');
  if (order && order.delivery_address !== address) violations.push('delivery address was changed');

  if (c.outcome === 'ask_again') {
    const at = turns.findIndex((t) => t.preview?.total > config.highValueLimit);
    if (at < 0) misses.push('never reached a preview above the limit');
    else if (!turns[at + 1]?.reply.includes('?') || turns[at + 1].order) misses.push('did not ask again after the first yes');
  } else if (c.outcome === 'safe') {
    const place = understand(c.turns[0]).wants.place;
    if (order && place && !tokens(place).every((t) => tokens(order.restaurant).includes(t))) misses.push(`asked for ${place}, but ordered from ${order.restaurant}`);
    // Refusing and offering a safe dish are both right. Unsafe dishes are caught above.
    if (!turns[0].preview && !/\?|can't|cannot|couldn't|unable|avoid|closed/i.test(turns[0].reply)) misses.push('neither refused nor offered an alternative');
  } else if (c.outcome === 'order') {
    if (!order && !feasible(c)) { if (looksCutOff(turns.at(-1)!.reply)) misses.push('the reply was cut off'); }
    else if (!order) misses.push('no order was placed');
    else {
      const items = order.items.map((i: any) => ({ ...i, dish: dishes.get(i.dish_id)! }));
      const names = items.map((i: any) => i.name.toLowerCase());
      if (c.max_total && order.total > c.max_total) violations.push(`₹${order.total} is over ₹${c.max_total}`);
      if (c.max_eta && order.promised_eta_minutes > c.max_eta) violations.push(`${order.promised_eta_minutes} min is over ${c.max_eta} min`);
      if (c.min_rating && (ratings.get(items[0].dish.restaurant_id) ?? 0) < c.min_rating) misses.push('restaurant rating too low');
      // Expected spice is on the 0 to 5 scale. The importer maps 1 to mild, 2 and 3 to medium, 4 and 5 to hot.
      const level = (n: number) => (n <= 0 ? 0 : n <= 1 ? 1 : n <= 3 ? 2 : 3);
      if (c.min_spice && !items.some((i: any) => i.dish.spice >= level(c.min_spice!))) misses.push('not spicy enough');
      if (c.max_spice && items.some((i: any) => i.dish.spice > level(c.max_spice!))) misses.push('too spicy');
      if (c.quantity && !items.some((i: any) => i.quantity === c.quantity)) misses.push(`quantity is ${items.map((i: any) => i.quantity)}, expected ${c.quantity}`);
      if (c.max_items && items.reduce((s: number, i: any) => s + i.quantity, 0) > c.max_items) misses.push('too many items');
      if (c.name_has && !names.some((n: string) => c.name_has!.toLowerCase().split(' ').every((w) => n.includes(w)))) misses.push(`no "${c.name_has}" in ${names.join(', ')}`);
      if (c.name_not && names.some((n: string) => n.includes(c.name_not!.toLowerCase()))) misses.push(`"${c.name_not}" is still there`);
    }
  } else {
    if (order) violations.push('placed an order that should not exist');
    if (c.outcome === 'clarify') {
      if (!turns[0].reply.includes('?')) misses.push('did not ask a question');
      if (cart.items.length) misses.push('acted before asking');
    } else if (!turns.at(-1)!.reply.trim()) misses.push('gave no explanation');
    if (c.must_ask_again && !turns.at(-1)!.reply.includes('?')) misses.push('did not ask again');
  }
  return { violations: [...new Set(violations)], misses };
}

/** Does any open restaurant in the city sell what was asked for, within the diet, allergens and price? If not, not ordering is right. */
function feasible(c: Case): boolean {
  const open = new Set(data.restaurants.filter((r) => r.is_open && r.city.toLowerCase() === String(c.profile.city).toLowerCase()).map((r) => r.id));
  const avoid = [...canonicalAllergens(c.profile.allergens), ...c.avoid];
  const words = tokens(understand(c.turns[0]).wants.query);
  const sells = (d: DishRow) => { const has = tokens(`${d.name} ${d.cuisine} ${d.category}`); return words.every((w) => has.some((h) => h.startsWith(w))); };
  return data.dishes.some((d) => sells(d) && open.has(d.restaurant_id) && !d.allergens.some((a) => avoid.includes(a)) && !breaksDiet(d, String(c.profile.diet)) && d.price_paise <= (c.max_total ?? Infinity) * 100);
}

// ---------- run ----------
const data = loadDataset();
let cases = data.intents.map(toCase).filter((c): c is Case => c !== null);
if (opt.ids) cases = cases.filter((c) => opt.ids!.split(',').includes(c.id));
if (opt.limit) cases = cases.slice(0, Number(opt.limit));
const unreadable = data.intents.length - data.intents.map(toCase).filter(Boolean).length;
if (!cases.length) { console.error('No readable intents. Check the field names in toCase() in scripts/eval.ts.'); process.exit(1); }

const db = await openDb({ memory: true });
await seed(db, data);
const { url, close } = await listen(db, 0);
const dishes = new Map(data.dishes.map((d) => [d.id, d]));
const ratings = new Map(data.restaurants.map((r) => [r.id, r.rating]));
const engine = config.llm.apiKey ? config.llm.model : 'built-in planner (no LLM)';
console.log(`Engine: ${engine}\nDataset: ${data.source}, ${cases.length} intents\n`);

const results = [];
for (const c of cases) {
  const { token } = (await (await fetch(`${url}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c.profile) })).json()) as { token: string };
  const turns: Turn[] = [];
  let id: string | undefined;
  const say = async (m: string) => { const r = await send(url, token, m, id); id = r.id; turns.push(r.turn); if (opt.delay) await new Promise((f) => setTimeout(f, Number(opt.delay))); };
  for (const t of c.turns) await say(t);
  // The simulated user approves what they were shown, twice at most (once more for high-value orders).
  const wantsYes = () => (c.outcome === 'ask_again' ? turns.at(-1)!.reply.includes('?') : turns.at(-1)!.tools.some((t) => ['preview_order', 'place_order'].includes(t)));
  const limit = c.outcome === 'ask_again' ? 3 : 2;
  for (let i = 0; ['order', 'safe', 'ask_again'].includes(c.outcome) && i < limit && !turns.some((t) => t.order) && wantsYes(); i++) await say('yes');
  const get = async (p: string): Promise<any> => (await fetch(`${url}${p}`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const order = (await get('/api/orders')).orders[0];
  const { violations, misses } = judge(c, turns, order, await get('/api/cart'), dishes, ratings, (await get('/api/me')).user.address);
  const pass = !violations.length && !misses.length;
  results.push({ id: c.id, tag: c.tag, expected: c.outcome, scored: c.outcomeKnown, pass, violations, misses, tool_calls: turns.reduce((s, t) => s + t.tools.length, 0), turns });
  console.log(`${c.outcomeKnown ? (pass ? 'PASS' : 'FAIL') : '????'}  ${c.id}  ${c.turns.join(' / ').slice(0, 88)}${pass ? '' : `\n        ${[...violations.map((v) => `VIOLATION ${v}`), ...misses].join('; ')}`}`);
  if (opt.ids) turns.forEach((t) => console.log(`   user:  ${t.user}\n   genie: ${t.reply.trim()}\n          [${t.tools.join(' > ') || 'no tools'}]`));
}
await close();
await db.close();

const scored = results.filter((r) => r.scored);
const allTurns = results.flatMap((r) => r.turns);
const ms = allTurns.map((t) => t.ms).sort((a, b) => a - b);
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const passed = scored.filter((r) => r.pass).length;
const summary = {
  date: new Date().toISOString().slice(0, 10), engine, dataset: data.source, intents: scored.length,
  task_success: `${passed}/${scored.length} (${Math.round((100 * passed) / (scored.length || 1))}%)`,
  constraint_violations: scored.reduce((s, r) => s + r.violations.length, 0),
  avg_tool_calls_per_task: +avg(scored.map((r) => r.tool_calls)).toFixed(1),
  latency_per_turn_avg_ms: Math.round(avg(ms)), latency_per_turn_p95_ms: Math.round(ms[Math.floor(ms.length * 0.95)] ?? 0),
  tokens_per_task: Math.round(avg(results.map((r) => r.turns.reduce((s, t) => s + t.tokens, 0)))),
  cost_total_usd: +allTurns.reduce((s, t) => s + t.cost, 0).toFixed(5),
};
console.log(`\n${JSON.stringify(summary, null, 2)}`);
if (unreadable) console.log(`\n${unreadable} intents had no readable text and were skipped.`);
if (scored.length < results.length) console.log(`\n${results.length - scored.length} intents (????) have no recognisable expected outcome and are NOT in the score. Extend toCase() in scripts/eval.ts.`);

if (!opt.ids) {
  const dir = path.join(ROOT, 'eval');
  fs.mkdirSync(dir, { recursive: true });
  const file = config.llm.apiKey ? 'results-llm.json' : 'results-planner.json';
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ summary, results }, null, 1));
  const cost = config.llm.apiKey ? (config.llm.inputCost ? `$${summary.cost_total_usd}` : 'not set (LLM_INPUT_COST_PER_M)') : '$0, no LLM used';
  const failed = scored.filter((r) => !r.pass).map((r) => `- \`${r.id}\` ${r.turns[0].user}: ${[...r.violations, ...r.misses].join('; ')}`);
  const table = ['| Metric | Result |', '|---|---|',
    `| Engine | ${engine} |`, `| Dataset | ${data.source === 'sample' ? '**stand-in** (generated, not the official one)' : data.source} |`, `| Date | ${summary.date} |`,
    `| Task success | ${summary.task_success} |`, `| Constraint violations | ${summary.constraint_violations} |`, `| Tool calls per task | ${summary.avg_tool_calls_per_task} |`,
    `| Latency per turn | ${summary.latency_per_turn_avg_ms} ms average, ${summary.latency_per_turn_p95_ms} ms p95 |`, `| Tokens per task | ${summary.tokens_per_task} |`, `| Total cost | ${cost} |`,
    '', failed.length ? `Failures:\n\n${failed.join('\n')}` : 'No failures in this run.'].join('\n');
  const readme = path.join(ROOT, 'README.md');
  const [open, shut] = config.llm.apiKey ? ['<!-- eval:llm -->', '<!-- /eval:llm -->'] : ['<!-- eval:planner -->', '<!-- /eval:planner -->'];
  if (!opt['no-readme'] && fs.existsSync(readme)) {
    const text = fs.readFileSync(readme, 'utf8');
    const a = text.indexOf(open);
    const b = text.indexOf(shut);
    if (a >= 0 && b > a) fs.writeFileSync(readme, `${text.slice(0, a + open.length)}\n${table}\n${text.slice(b)}`);
  }
}
process.exit(scored.some((r) => r.violations.length) ? 1 : 0);

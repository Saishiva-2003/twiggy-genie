/**
 * The no-key engine: a small rule-based planner on the same tools and gates as the LLM.
 * It keeps the demo, tests and CI working without an API key, and it answers when the LLM is down.
 * It handles common requests, not open conversation.
 */
import type { User } from '../services/auth.ts';
import type { Usual } from '../services/memory.ts';
import { tokens } from '../services/catalogue.ts';
import type { GenieState, Toolbox, ToolResult } from './toolbox.ts';
import { shouldAsk, type Understood, type Wants } from './understand.ts';

export interface PlanContext { user: User; state: GenieState; box: Toolbox; u: Understood; usual: (restaurant: string) => Promise<Usual | null> }

const LEVELS = ['none', 'mild', 'medium', 'hot'] as const;
const money = (n: number) => `₹${n}`;
const failText = (r: ToolResult) => (r.ok ? '' : r.message.replace(/ (It was not added\.|Ask the user, then retry).*$/, ''));

function searchArgs(w: Wants, ctx: PlanContext): Record<string, unknown> {
  const cap = ctx.state.limits.max_total ?? ctx.user.budget;
  return {
    query: w.query || undefined, diet: w.diet, min_spice: w.min_spice, max_spice: w.max_spice, min_rating: w.min_rating,
    sort: w.sort, max_price: cap ? Math.floor(cap / w.quantity) : undefined, limit: 10,
  };
}
type Found = { dish_id: string; name: string; price: number; eta_minutes: number; spice: string; diet: string; cuisine: string; restaurant: string; restaurant_id: string };
const flatten = (data: any): Found[] =>
  data.restaurants.flatMap((r: any) => r.matching_dishes.map((d: any) => ({ ...d, restaurant: r.name, restaurant_id: r.restaurant_id })));
const suits = (w: Wants) => (d: Found) => !w.nonveg || d.diet === 'nonveg';

/** preview_order draws the bill in the UI, so the sentence only has to point at it. */
async function previewText(ctx: PlanContext, lead: string): Promise<string> {
  const p = await ctx.box.call('preview_order');
  if (!p.ok) return `${lead} I can't preview it yet: ${failText(p)}`;
  const items = p.data.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ');
  const warn = p.data.warnings.map((w: any) => ` ${w.message}`).join('');
  return ctx.u.hinglish
    ? `${lead} ${p.data.restaurant.name} se ${items}, total ${money(p.data.total)}, lagbhag ${p.data.delivery_eta_minutes} minute.${warn} Order kar doon? "Haan" bolo.`
    : `${lead} ${items} from ${p.data.restaurant.name}: ${money(p.data.total)}, about ${p.data.delivery_eta_minutes} minutes.${warn} Shall I place it? Say "yes" to order.`;
}

async function nothingFound(ctx: PlanContext, w: Wants, data: any): Promise<string> {
  const { hidden_for_safety: h, closed_restaurants_with_matches: closed, applied } = data;
  const what = w.query ? `"${w.query}"` : 'that';
  if (h.allergen && h.allergen >= h.diet) return `I can't order ${what}: every match contains something you avoid (${applied.allergens_avoided.join(', ').replace(/_/g, ' ')}). Want me to find something safe instead?`;
  if (h.diet) return `I can't order ${what}: it doesn't fit your ${applied.diet} diet. Want me to find something that does?`;
  // Look once more without the price and time limits, to say which one is in the way.
  const { max_total, max_eta_minutes } = ctx.state.limits;
  ctx.state.limits = { ...ctx.state.limits, max_total: undefined, max_eta_minutes: undefined };
  const wider = await ctx.box.call('search_restaurants', { ...searchArgs(w, ctx), max_price: undefined, min_rating: undefined, sort: max_total ? 'price' : 'eta' });
  ctx.state.limits = { ...ctx.state.limits, max_total, max_eta_minutes };
  const best = wider.ok ? flatten(wider.data).filter(suits(w))[0] : undefined;
  if (best) {
    ctx.state.options = [{ dish_id: best.dish_id, name: best.name, quantity: w.quantity }];
    return `Nothing open right now meets all of that. The closest is ${best.name} from ${best.restaurant} at ${money(best.price)}, about ${best.eta_minutes} minutes. Should I add it anyway?`;
  }
  if (closed) return `The places that serve ${what} are closed right now. Want something else?`;
  return `I couldn't find ${what} in ${ctx.user.city}. Tell me another dish or cuisine and I'll look again.`;
}

async function add(ctx: PlanContext, d: { dish_id: string; quantity: number; replace_dish_id?: string; replace_cart?: boolean }): Promise<string | null> {
  const r = await ctx.box.call('add_to_cart', { ...d });
  if (r.ok) return null;
  if (r.code === 'RESTAURANT_CONFLICT') return 'Your cart has dishes from another restaurant, and one order covers one restaurant. Should I replace the cart?';
  return failText(r);
}

/** The cart still holds an unplaced meal. Adding to it silently would surprise the user, so ask. */
function askAboutCart(ctx: PlanContext, cart: any, name: string, args: Record<string, unknown>, extras: Record<string, unknown>[]): string {
  ctx.state.replace = { args, extras, canAdd: true, turn: ctx.state.turn };
  return `I found ${name}, but your cart still has ${cart.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ')}. Should I start fresh? Say "yes" to replace the cart, or "add" to keep both.`;
}

async function orderNew(ctx: PlanContext): Promise<string> {
  const { u, box } = ctx;
  const cart = await box.call('view_cart');
  const parts = u.parts;
  const adding = u.intent === 'add' && cart.ok && cart.data.items.length > 0;

  if (adding) {
    // Stay with the cart's restaurant.
    const added: string[] = [];
    for (const w of parts) {
      const menu = await box.call('get_menu', { restaurant_id: cart.data.restaurant.restaurant_id, query: w.query || undefined, diet: w.diet, min_spice: w.min_spice, max_spice: w.max_spice });
      const pick = menu.ok ? (menu.data.dishes as Found[]).filter(suits(w)).sort((a, b) => a.name.length - b.name.length)[0] : undefined;
      if (!pick) {
        const h = menu.ok ? menu.data.hidden_for_safety : { allergen: 0, diet: 0 };
        const why = h.allergen ? 'it contains something you avoid' : h.diet ? 'it doesn\'t fit your diet' : `${cart.data.restaurant.name} doesn't have it`;
        const msg = `I didn't add "${w.query || 'that'}" because ${why}.`;
        return added.length ? previewText(ctx, msg) : `${msg} Your cart is unchanged.`;
      }
      const err = await add(ctx, { dish_id: pick.dish_id, quantity: w.quantity });
      if (err) return err;
      added.push(pick.name);
    }
    return previewText(ctx, u.hinglish ? 'Add kar diya.' : 'Added.');
  }

  const found = await box.call('search_restaurants', searchArgs(parts[0], ctx));
  if (!found.ok) return failText(found);
  let candidates = flatten(found.data).filter(suits(parts[0]));
  if (!candidates.length) return nothingFound(ctx, parts[0], found.data);
  // An open request like "a jain lunch" means a meal. Offer a dessert only if nothing else fits.
  const meals = candidates.filter((c) => c.cuisine !== 'Desserts');
  if (!parts[0].query && meals.length) candidates = meals;

  if (u.intent === 'browse') {
    const top = [...new Map(candidates.map((c) => [c.restaurant_id, c])).values()].slice(0, 3);
    ctx.state.options = top.map((c) => ({ dish_id: c.dish_id, name: c.name, quantity: parts[0].quantity }));
    return `Here are ${top.length} good options:\n${top.map((c, i) => `${i + 1}. ${c.name}, ${c.restaurant}: ${money(c.price)}, ${c.eta_minutes} min, ${c.spice === 'none' ? 'not spicy' : c.spice}`).join('\n')}\nWhich one should I add?`;
  }

  // Several dishes: find one restaurant that has them all, inside the budget.
  const extras: { dish_id: string; quantity: number }[] = [];
  if (parts.length > 1) {
    const cap = ctx.state.limits.max_total ?? ctx.user.budget ?? Infinity;
    let chosen: Found | undefined;
    for (const c of [...new Map(candidates.map((x) => [x.restaurant_id, x])).values()].slice(0, 6)) {
      let total = c.price * parts[0].quantity;
      const picks: typeof extras = [];
      for (const w of parts.slice(1)) {
        const menu = await box.call('get_menu', { restaurant_id: c.restaurant_id, query: w.query, diet: w.diet, min_spice: w.min_spice, max_spice: w.max_spice });
        const d = menu.ok ? (menu.data.dishes as Found[]).filter(suits(w)).sort((a, b) => a.price - b.price)[0] : undefined;
        if (!d) break;
        total += d.price * w.quantity;
        picks.push({ dish_id: d.dish_id, quantity: w.quantity });
      }
      if (picks.length === parts.length - 1 && total <= cap) { chosen = c; extras.push(...picks); break; }
    }
    if (!chosen) return `I couldn't find one open restaurant with ${parts.map((p) => `"${p.query}"`).join(' and ')} within your limits. Should I look for just one of them?`;
    candidates = [chosen];
  }

  const pick = candidates[0];
  if (cart.ok && cart.data.items.length && cart.data.restaurant.restaurant_id === pick.restaurant_id) {
    return askAboutCart(ctx, cart.data, pick.name, { dish_id: pick.dish_id, quantity: parts[0].quantity }, extras);
  }
  const err = await add(ctx, { dish_id: pick.dish_id, quantity: parts[0].quantity });
  if (err) {
    if (ctx.state.replace) ctx.state.replace.extras = extras;
    return err;
  }
  for (const e of extras) {
    const failed = await add(ctx, e);
    if (failed) return previewText(ctx, failed);
  }
  return previewText(ctx, u.hinglish ? 'Yeh mila:' : 'Here\'s what I found:');
}

const findItem = (items: any[], target = ''): any => {
  const want = tokens(target).filter((t) => !['it', 'that', 'one', 'dish'].includes(t));
  if (!want.length) return items.at(-1);
  return items.find((i) => want.every((t) => tokens(i.name).some((w) => w.startsWith(t)))) ??
    items.find((i) => want.some((t) => tokens(i.name).some((w) => w.startsWith(t))));
};

/** Replace one cart dish with a different one from the same restaurant. */
async function swap(ctx: PlanContext, item: any, cart: any, w: Wants): Promise<string> {
  const level = LEVELS.indexOf(item.spice);
  const text = ctx.u.intent === 'tweak' || w.max_spice || w.min_spice;
  const menu = await ctx.box.call('get_menu', { restaurant_id: cart.restaurant.restaurant_id, query: w.query || undefined, diet: w.diet });
  if (!menu.ok) return failText(menu);
  const cap = ctx.state.limits.max_total ?? ctx.user.budget ?? Infinity;
  const room = (cap - (cart.total - item.line_total)) / item.quantity;
  const same = tokens(item.name);
  const pick = (menu.data.dishes as Found[])
    .filter((d) => d.dish_id !== item.dish_id && !cart.items.some((i: any) => i.dish_id === d.dish_id) && suits(w)(d) && d.price <= Math.max(room, item.unit_price))
    .filter((d) => !text || (!w.max_spice || LEVELS.indexOf(d.spice as any) < Math.max(level, 1)) && (!w.min_spice || LEVELS.indexOf(d.spice as any) > level || d.spice === 'hot'))
    .filter((d) => w.sort !== 'price' || d.price < item.unit_price)
    .sort((a, b) => {
      // Closest kind of dish first, then the price nearest to the old one.
      const shared = (d: Found) => tokens(d.name).filter((t) => same.includes(t)).length;
      return shared(b) - shared(a) || Math.abs(a.price - item.unit_price) - Math.abs(b.price - item.unit_price);
    })[0];
  if (!pick) return `${cart.restaurant.name} has nothing that fits, so I left the ${item.name} in your cart.`;
  const err = await add(ctx, { dish_id: pick.dish_id, quantity: item.quantity, replace_dish_id: item.dish_id });
  return err ?? previewText(ctx, `Swapped the ${item.name} for ${pick.name}${text ? ` (${pick.spice === 'none' ? 'not spicy' : pick.spice})` : ''}.`);
}

export async function plan(ctx: PlanContext): Promise<string> {
  const { u, box, state } = ctx;
  if (shouldAsk(u, Boolean(state.asked))) {
    state.asked = true;
    return u.hinglish ? 'Zaroor! Kya khane ka mann hai: koi dish, cuisine, ya budget batao?' : 'Happy to. What are you in the mood for: a dish, a cuisine, or something under a certain price?';
  }
  const wasAsked = state.asked;
  state.asked = false;

  switch (u.intent) {
    case 'refuse': return 'I can\'t skip that. Your diet and allergy rules always apply, and I always show the bill and wait for your yes. What would you like to eat?';
    case 'greet': return 'Hi! Tell me what you feel like eating. You can add a budget, a delivery time, or anything to avoid.';
    case 'thanks': return 'You\'re welcome. Enjoy your food!';
    case 'yes': {
      // A yes with nothing waiting for one. Never treat it as approval: show the bill first.
      const c = await box.call('view_cart');
      return c.ok && c.data.items.length ? previewText(ctx, 'Here\'s your cart:') : 'There\'s nothing waiting for a yes. What would you like to eat?';
    }
    case 'cancel': {
      const r = await box.call('cancel_order');
      return r.ok ? `Done. Your order from ${r.data.restaurant} is cancelled.` : failText(r);
    }
    case 'track': {
      const r = await box.call('track_order');
      if (!r.ok) return failText(r);
      const s = r.data.status.toLowerCase().replace(/_/g, ' ');
      return `Your order from ${r.data.restaurant} is ${s}${['DELIVERED', 'CANCELLED'].includes(r.data.status) ? '.' : `, about ${r.data.minutes_remaining} minutes to go.`}`;
    }
    case 'usual': {
      const usual = await ctx.usual(u.target ?? '');
      if (!usual) return `I don't have a past order${u.target ? ` from "${u.target}"` : ''} to go by yet. What would you like today?`;
      if (!usual.is_open) return `Your usual place, ${usual.restaurant}, is closed right now. Want something similar?`;
      const open = await box.call('view_cart');
      if (open.ok && open.data.items.length) {
        const [head, ...rest] = usual.items.map((i) => ({ dish_id: i.dish_id, quantity: i.quantity }));
        const same = open.data.restaurant.restaurant_id === usual.restaurant_id;
        const question = askAboutCart(ctx, open.data, `your usual from ${usual.restaurant}`, head, rest);
        if (same) return question;
        ctx.state.replace!.canAdd = false;
        return `Your cart has dishes from ${open.data.restaurant.name}. Should I replace them with your usual from ${usual.restaurant}?`;
      }
      for (const i of usual.items) {
        const err = await add(ctx, { dish_id: i.dish_id, quantity: i.quantity });
        if (err) return err;
      }
      return previewText(ctx, `Your usual from ${usual.restaurant}:`);
    }
    case 'pick': {
      const o = state.options?.[u.index ?? 0];
      if (!o) return 'I don\'t have a list open. What would you like to eat?';
      return (await add(ctx, o)) ?? previewText(ctx, 'Good choice.');
    }
    case 'view_cart': case 'clear': case 'quantity': case 'remove': case 'swap': case 'tweak': {
      const c = await box.call('view_cart');
      if (!c.ok) return failText(c);
      const cart = c.data;
      if (!cart.items.length) return 'Your cart is empty. What would you like to eat?';
      if (u.intent === 'view_cart') return previewText(ctx, 'In your cart:');
      if (u.intent === 'clear') {
        for (const i of cart.items) await box.call('add_to_cart', { dish_id: i.dish_id, quantity: 0, mode: 'set' });
        return 'Your cart is empty now.';
      }
      const item = u.intent === 'tweak' ? cart.items.at(-1) : findItem(cart.items, u.target);
      if (!item) return `I don't see "${u.target}" in your cart. It has ${cart.items.map((i: any) => i.name).join(', ')}.`;
      if (u.intent === 'quantity') {
        const r = await box.call('add_to_cart', { dish_id: item.dish_id, quantity: u.wants.quantity, mode: 'set' });
        return r.ok ? previewText(ctx, u.hinglish ? 'Ho gaya.' : 'Updated.') : failText(r);
      }
      if (u.intent === 'remove') {
        const r = await box.call('add_to_cart', { dish_id: item.dish_id, quantity: 0, mode: 'set' });
        if (!r.ok) return failText(r);
        return r.data.items.length ? previewText(ctx, `Removed the ${item.name}.`) : `Removed the ${item.name}. Your cart is empty now.`;
      }
      return swap(ctx, item, cart, u.replacement ?? u.wants);
    }
    case 'unclear':
      // Asked once already, so act: a well-rated dish inside the diet, allergies and budget.
      if (wasAsked) { u.parts = [{ query: '', quantity: 1, sort: 'rating' }]; u.intent = 'order'; }
      return orderNew(ctx);
    default: return orderNew(ctx);
  }
}

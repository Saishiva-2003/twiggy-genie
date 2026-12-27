import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.ts';
import type { Db } from '../db.ts';
import { AppError } from '../errors.ts';
import { looksInjected } from '../domain/sanitize.ts';
import {
  createEvalUser, evalProfileSchema, issueToken, listMcpTokens, login, profileSchema, revokeMcpToken, revokeToken,
  signup, signupSchema, updateProfile, type User,
} from '../services/auth.ts';
import { addToCart, clearCart, MAX_QUANTITY, viewCart } from '../services/cart.ts';
import { getMenu, getRestaurant, searchRestaurants, SPICE } from '../services/catalogue.ts';
import { subscribe } from '../services/events.ts';
import { groupAdd, groupView, openGroup } from '../services/group.ts';
import { timeSuggestions, usual } from '../services/memory.ts';
import { cancelOrder, listOrders, placeOrder, previewOrder, trackOrder } from '../services/orders.ts';
import { parse, rateLimit, requireUser, SESSION_COOKIE, sse, tokenOf, type Authed } from './http.ts';

const SESSION_SECONDS = 7 * 24 * 3600;
const cookie = { httpOnly: true, sameSite: 'lax', secure: config.production, path: '/' } as const;
const userOf = (req: unknown): User => (req as Authed).user;

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const list = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const filterQuery = {
  query: z.string().max(120).optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
  exclude_allergens: list.optional(),
  max_price: z.coerce.number().positive().optional(),
  min_spice: z.enum(SPICE).optional(),
  max_spice: z.enum(SPICE).optional(),
};
const searchQuery = z.object({
  ...filterQuery,
  cuisine: z.string().max(60).optional(),
  veg_only: bool.optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta_minutes: z.coerce.number().positive().optional(),
  include_closed: bool.optional(),
  sort: z.enum(['relevance', 'rating', 'eta', 'price']).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
const cartBody = z.object({
  dish_id: z.string(), quantity: z.number().int().min(0).max(MAX_QUANTITY).optional(), mode: z.enum(['add', 'set']).optional(),
  replace_dish_id: z.string().optional(), replace_cart: z.boolean().optional(),
});

export function apiRouter(db: Db): Router {
  const r = Router();
  const auth = requireUser(db);
  const loginLimit = rateLimit(20, 60_000);

  r.get('/health', async (_req, res) => {
    const [{ n }] = await db.query('SELECT count(*)::int AS n FROM dishes');
    res.json({ ok: true, db: db.kind, dishes: n, llm: config.llm.apiKey ? config.llm.model : null });
  });

  // ---------- auth and profile ----------
  const startSession = async (res: any, user: User) => {
    res.cookie(SESSION_COOKIE, await issueToken(db, user.id, 'session', SESSION_SECONDS), { ...cookie, maxAge: SESSION_SECONDS * 1000 });
    res.json({ user });
  };
  r.post('/auth/signup', loginLimit, async (req, res) => startSession(res, await signup(db, parse(signupSchema, req.body))));
  r.post('/auth/login', loginLimit, async (req, res) => {
    const b = parse(z.object({ email: z.string().max(200), password: z.string().max(200) }), req.body);
    await startSession(res, await login(db, b.email, b.password));
  });
  r.post('/auth/logout', async (req, res) => {
    const t = tokenOf(req);
    if (t) await revokeToken(db, t);
    res.clearCookie(SESSION_COOKIE, cookie).json({ ok: true });
  });
  r.get('/me', auth, (req, res) => { res.json({ user: userOf(req) }); });
  r.put('/me', auth, async (req, res) => { res.json({ user: await updateProfile(db, userOf(req).id, parse(profileSchema, req.body)) }); });

  r.get('/mcp-tokens', auth, async (req, res) => { res.json({ tokens: await listMcpTokens(db, userOf(req).id) }); });
  r.post('/mcp-tokens', auth, async (req, res) => {
    const { label } = parse(z.object({ label: z.string().trim().max(60).default('MCP client') }), req.body);
    res.status(201).json({ token: await issueToken(db, userOf(req).id, 'mcp', 90 * 24 * 3600, label) });
  });
  r.delete('/mcp-tokens/:id', auth, async (req, res) => { await revokeMcpToken(db, userOf(req).id, String(req.params.id)); res.json({ ok: true }); });

  /** Contract for the automated tests. */
  r.post('/eval/token', rateLimit(300, 60_000), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError('DISABLED', 'Eval tokens are turned off on this server.', 403);
    const { token, user } = await createEvalUser(db, parse(evalProfileSchema, req.body));
    res.json({ token, user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } });
  });

  // ---------- commerce ----------
  r.get('/cities', async (_req, res) => { res.json({ cities: (await db.query('SELECT DISTINCT city FROM restaurants ORDER BY city')).map((c) => c.city) }); });
  r.get('/restaurants', auth, async (req, res) => { res.json(await searchRestaurants(db, userOf(req), parse(searchQuery, req.query))); });
  r.get('/restaurants/:id/menu', auth, async (req, res) => {
    const id = String(req.params.id);
    const place = await getRestaurant(db, userOf(req), id);
    const menu = await getMenu(db, userOf(req), id, parse(z.object(filterQuery), req.query));
    // People may read the description. Agents never receive it, and flagged text is withheld here too.
    res.json({ ...menu, description: looksInjected(place.description) ? null : place.description, description_flagged: place.description_flagged });
  });
  r.get('/cart', auth, async (req, res) => { res.json(await viewCart(db, userOf(req))); });
  r.post('/cart/items', auth, async (req, res) => { res.json(await addToCart(db, userOf(req), parse(cartBody, req.body))); });
  r.delete('/cart', auth, async (req, res) => { res.json(await clearCart(db, userOf(req))); });
  r.post('/orders/preview', auth, async (req, res) => { res.json(await previewOrder(db, userOf(req))); });
  r.post('/orders', auth, async (req, res) => {
    const { confirmation_id } = parse(z.object({ confirmation_id: z.string().max(100) }), req.body);
    res.status(201).json(await placeOrder(db, userOf(req), confirmation_id));
  });
  r.get('/orders', auth, async (req, res) => { res.json({ orders: await listOrders(db, userOf(req)) }); });
  r.get('/orders/:id', auth, async (req, res) => { res.json(await trackOrder(db, userOf(req), String(req.params.id))); });
  r.post('/orders/:id/cancel', auth, async (req, res) => { res.json(await cancelOrder(db, userOf(req), String(req.params.id))); });

  /** Live order status and cart changes for the signed-in user. */
  r.get('/events', auth, (req, res) => {
    const send = sse(res);
    send({ type: 'hello' });
    const stop = subscribe(userOf(req).id, send);
    const beat = setInterval(() => res.write(': ping\n\n'), 20_000);
    res.on('close', () => { clearInterval(beat); stop(); });
  });
  r.get('/suggestions', auth, async (req, res) => { res.json({ ...timeSuggestions(), usual: await usual(db, userOf(req)) }); });

  // ---------- group orders: the link code is the credential ----------
  const guestLimit = rateLimit(240, 60_000);
  r.post('/group', auth, async (req, res) => { res.json(await openGroup(db, userOf(req))); });
  r.get('/group/:code', guestLimit, async (req, res) => { res.json(await groupView(db, String(req.params.code))); });
  r.post('/group/:code/items', guestLimit, async (req, res) => {
    const b = parse(z.object({ guest: z.string().trim().min(1).max(30), dish_id: z.string(), quantity: z.number().int().min(0).max(5) }), req.body);
    if (looksInjected(b.guest)) throw new AppError('INVALID_INPUT', 'Please use a normal name.', 400);
    res.json(await groupAdd(db, String(req.params.code), b.guest, b.dish_id, b.quantity));
  });
  return r;
}

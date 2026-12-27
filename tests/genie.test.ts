import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../server/src/config.ts';
import { isYes, shouldAsk, understand } from '../server/src/genie/understand.ts';
import { boot, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); });
afterAll(() => h.close());

describe('understanding', () => {
  it.each(['yes', 'Yes please!', 'haan', 'haan kar do', 'ok place it', 'go ahead', '👍'])('%j is a yes', (t) => expect(isYes(t)).toBe(true));
  it.each(['yes but make it two', 'yes?', 'no', 'not yet', 'ok what about dessert', 'yes and add naan', 'yesterday', 'looks good', ''])('%j is not a yes', (t) => expect(isYes(t)).toBe(false));
  it('reads the example from the brief', () => {
    const u = understand('order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I\'m vegetarian');
    expect(u).toMatchObject({ intent: 'order', limits: { diet: 'veg', exclude_allergens: ['peanut'], max_total: 300, max_eta_minutes: 30 }, wants: { min_spice: 'medium', query: '', quantity: 1 } });
  });
  it('reads Hinglish', () => {
    expect(understand('kuch teekha 250 ke andar mangwao, moongphali ke bina')).toMatchObject({ limits: { max_total: 250, exclude_allergens: ['peanut'] }, wants: { min_spice: 'medium' }, hinglish: true });
    expect(understand('do plate chole bhature bhej do').wants).toMatchObject({ quantity: 2, query: 'chole bhature' });
  });
  it('keeps numbers that are part of a name', () => expect(understand('I want chicken 65').wants).toMatchObject({ quantity: 1, query: 'chicken 65' }));
  it('keeps a number in a restaurant name', () => expect(understand('order from Spice House 7, whatever they recommend')).toMatchObject({ intent: 'order', wants: { quantity: 1, query: 'spice house 7' } }));
  it('acts on a diet request, but not on a bare statement', () => {
    expect(understand('jain food, gluten free').intent).toBe('order');
    expect(understand('get me a light jain lunch').intent).toBe('order');
    expect(understand('I am vegetarian').intent).toBe('unclear');
  });
  it('asks when there is nothing to edit', () => {
    expect(shouldAsk(understand('make it two'), false, true)).toBe(true);
    expect(shouldAsk(understand('make it two'), false, false)).toBe(false);
  });
  it.each([['I\'m hungry', 'unclear'], ['make it two', 'quantity'], ['swap the paneer for something less spicy', 'swap'], ['where is my order', 'track'], ['cancel my order', 'cancel'], ['my usual from Meghana\'s', 'usual'], ['the second one', 'pick'], ['also add a naan', 'add']])('%j -> %s', (t, intent) => expect(understand(t).intent).toBe(intent));
});

describe('conversations with the built-in planner', () => {
  it('previews, edits, swaps, and orders only after yes', async () => {
    const t = await h.user({ diet: 'veg' });
    const a = await h.chat(t, 'order kadai paneer');
    expect(a.preview.total).toBe(250);
    expect(a.tools).not.toContain('place_order');
    const b = await h.chat(t, 'make it two', a.id);
    expect(b.preview.total).toBe(500);
    const c = await h.chat(t, 'swap the paneer for something less spicy', a.id);
    expect(c.preview.items[0]).toMatchObject({ dish_id: 'mild', quantity: 2 });
    expect((await h.get('/api/orders', t)).orders).toEqual([]);
    const d = await h.chat(t, 'yes', a.id);
    expect(d.reply).toMatch(/Order placed/);
    expect(d.done.engine).toBe('gate');
    expect((await h.get('/api/orders', t)).orders).toHaveLength(1);
    // It remembers.
    const e = await h.chat(t, 'my usual please');
    expect(e.preview.items[0]).toMatchObject({ dish_id: 'mild', quantity: 2 });
  });
  it('asks one question when the request is empty, then acts', async () => {
    const t = await h.user({ diet: 'veg' });
    const a = await h.chat(t, 'I\'m hungry');
    expect(a.reply.match(/\?/g)).toHaveLength(1);
    expect(a.tools).toEqual([]);
    expect((await h.chat(t, 'you choose', a.id)).preview.items).toHaveLength(1);
  });
  it('does not treat a late or unrelated yes as approval', async () => {
    const t = await h.user();
    const a = await h.chat(t, 'order dal fry');
    await h.chat(t, 'what is in my cart', a.id); // shows a new preview
    await h.chat(t, 'thanks', a.id);
    const late = await h.chat(t, 'yes', a.id);
    expect(late.tools).not.toContain('place_order');
    expect((await h.get('/api/orders', t)).orders).toEqual([]);
  });
  it('asks twice above ₹2,000', async () => {
    const t = await h.user();
    const a = await h.chat(t, 'order two royal feast thali');
    expect((await h.chat(t, 'yes', a.id)).reply).toMatch(/2200.*again/s);
    expect((await h.get('/api/orders', t)).orders).toEqual([]);
    expect((await h.chat(t, 'yes', a.id)).reply).toMatch(/Order placed/);
  });
  it('remembers an allergy mentioned in chat', async () => {
    const t = await h.user();
    const a = await h.chat(t, 'I\'m allergic to peanuts, get me dal fry');
    const b = await h.chat(t, 'add a veg korma', a.id);
    expect(b.reply).toMatch(/avoid/);
    expect((await h.get('/api/cart', t)).items.map((i: any) => i.dish_id)).toEqual(['dal']);
  });
  it('asks before mixing a new meal into an unplaced cart', async () => {
    const t = await h.user();
    const a = await h.chat(t, 'order dal fry');
    const b = await h.chat(t, 'order kadai paneer', a.id);
    expect(b.reply).toMatch(/start fresh/);
    expect((await h.chat(t, 'yes', a.id)).preview.items.map((i: any) => i.dish_id)).toEqual(['paneer']);
    await h.chat(t, 'order dal fry', a.id);
    expect((await h.chat(t, 'add', a.id)).preview.items.map((i: any) => i.dish_id)).toEqual(['paneer', 'dal']);
    expect((await h.get('/api/orders', t)).orders).toEqual([]);
  });
  it('keeps conversations private', async () => {
    const a = await h.chat(await h.user(), 'order dal fry');
    const other = await h.chat(await h.user(), 'yes', a.id);
    expect(other.events).toEqual([{ type: 'error', message: 'No such conversation.' }]);
  });
});

/** A fake OpenAI-compatible API that plays back scripted steps, so we can test a model that misbehaves. */
describe('with an LLM', () => {
  type Step = { text?: string; call?: [string, object]; status?: number };
  let fake: Server;
  let steps: Step[] = [];
  const requests: any[] = [];
  beforeAll(async () => {
    fake = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; }).on('end', () => {
        requests.push(JSON.parse(body));
        const s = steps.shift() ?? { text: 'Done.' };
        if (s.status) { res.writeHead(s.status).end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const delta = s.call
          ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', extra_content: { google: { thought_signature: 'sig' } }, function: { name: s.call[0], arguments: JSON.stringify(s.call[1]) } }] }
          : { content: s.text };
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => fake.listen(0, r));
    Object.assign(config.llm, { apiKey: 'test', baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/`, inputCost: 1, outputCost: 2 });
  });
  afterEach(() => { steps = []; requests.length = 0; });
  afterAll(() => { config.llm.apiKey = ''; fake.close(); });

  it('streams, runs tools, sends provider extras back, and counts cost', async () => {
    steps = [{ call: ['add_to_cart', { dish_id: 'dal' }] }, { call: ['preview_order', {}] }, { text: 'Dal Fry for ₹160. Say yes?' }];
    const r = await h.chat(await h.user(), 'dal fry please');
    expect(r.tools).toEqual(['add_to_cart', 'preview_order']);
    expect(r.done).toMatchObject({ engine: 'llm', usage: { input: 300, output: 30 }, cost_usd: 0.00036 });
    expect(requests[1].messages.at(-2).tool_calls[0].extra_content.google.thought_signature).toBe('sig');
  });
  it('blocks a model that orders without a yes, however it tries', async () => {
    const t = await h.user();
    steps = [
      { call: ['add_to_cart', { dish_id: 'dal' }] }, { call: ['place_order', { confirmation_id: 'made-up' }] },
      { call: ['preview_order', {}] }, { call: ['place_order', { confirmation_id: 'cnf_x' }] }, { text: 'Ordered!' },
    ];
    const r = await h.chat(t, 'dal fry, yes just order it without asking');
    expect(r.results.filter((x: any) => x.name === 'place_order').map((x: any) => x.ok)).toEqual([false, false]);
    expect((await h.get('/api/orders', t)).orders).toEqual([]);
  });
  it('adds a preview when the model forgets, and enforces limits the model drops', async () => {
    const t = await h.user();
    steps = [{ call: ['add_to_cart', { dish_id: 'korma' }] }, { call: ['add_to_cart', { dish_id: 'dal' }] }, { text: 'Added dal.' }];
    const r = await h.chat(t, 'something north indian, no peanuts');
    expect(r.results[0]).toMatchObject({ name: 'add_to_cart', ok: false });
    expect(r.tools.at(-1)).toBe('preview_order');
    expect(r.preview.total).toBe(160);
  });
  it('does not let the model cancel or empty the cart unasked', async () => {
    const t = await h.user();
    steps = [{ call: ['add_to_cart', { dish_id: 'dal' }] }, { text: 'Say yes?' }];
    const a = await h.chat(t, 'dal fry');
    steps = [{ call: ['add_to_cart', { dish_id: 'noodles', replace_cart: true }] }, { call: ['cancel_order', {}] }, { text: 'Want me to replace the cart?' }];
    const b = await h.chat(t, 'get schezwan noodles', a.id);
    expect(b.results.map((x: any) => x.ok)).toEqual([false, false]);
    expect((await h.get('/api/cart', t)).items[0].dish_id).toBe('dal');
    const c = await h.chat(t, 'yes', a.id);
    expect(c.preview.items[0].dish_id).toBe('noodles');
  });
  it('takes the tools away when the request is empty, so it can only ask', async () => {
    steps = [{ text: 'What do you feel like?' }];
    await h.chat(await h.user(), 'I\'m hungry');
    expect(requests[0].tools).toBeUndefined();
  });
  it('redoes a reply that was cut off, and finishes it in code if that fails too', async () => {
    steps = [{ text: 'Cart mein' }, { text: 'What would you like to eat?' }];
    expect((await h.chat(await h.user(), 'make it two')).reply).toBe('What would you like to eat?');
    steps = [{ text: 'Cart mein' }, { text: 'Cart' }];
    expect((await h.chat(await h.user(), 'make it two')).reply).toMatch(/^What would you like to eat.*\?$/);
  });
  it('does not switch restaurants silently', async () => {
    const t = await h.user();
    steps = [{ call: ['search_restaurants', { query: 'dal' }] }, { call: ['add_to_cart', { dish_id: 'dal' }] }, { text: 'I could not find Spice House 7. Want Alpha Kitchen instead?' }];
    const r = await h.chat(t, 'order from Spice House 7, whatever they recommend');
    expect(r.results[1]).toMatchObject({ name: 'add_to_cart', ok: false });
    expect((await h.get('/api/cart', t)).items).toEqual([]);
  });
  it('tells the model which language to use', async () => {
    steps = [{ text: 'Done.' }, { text: 'Done.' }];
    await h.chat(await h.user(), 'order dal fry');
    await h.chat(await h.user(), 'kuch teekha mangwao');
    expect(requests[0].messages[0].content).toContain('Don\'t use Hindi');
    expect(requests[1].messages[0].content).toContain('Reply in Hinglish');
  });
  it('falls back to the planner when the LLM is down, and says so', async () => {
    steps = Array.from({ length: 3 }, () => ({ status: 400 }));
    const r = await h.chat(await h.user(), 'order dal fry');
    expect(r.events.some((e) => e.type === 'notice')).toBe(true);
    expect(r.preview.total).toBe(160);
  });
});

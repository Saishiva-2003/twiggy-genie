# Twiggy Genie

Order food by talking. This repo has three pieces that share one codebase:

- **Commerce API**: restaurants, menus, carts, orders and an order-status simulator
- **MCP server** at `/mcp`: eight tools over Streamable HTTP, with a bearer token per user
- **Genie**: a web agent that orders through the same MCP tools, with a live cart, a tool trace and live order tracking

How it works and why: [ARCHITECTURE.md](ARCHITECTURE.md).

## Try it live

| What | Where |
|---|---|
| Web app | https://twiggy-genie-xv2x.onrender.com |
| MCP endpoint | `https://twiggy-genie-xv2x.onrender.com/mcp` |
| Test token | `POST https://twiggy-genie-xv2x.onrender.com/api/eval/token` |

It runs on a free plan, so the first request after a quiet spell can take up to a minute.

### Test login

| Email | Password | Profile |
|---|---|---|
| `demo@example.com` | `twiggy-demo-2026` | Vegetarian, peanut allergy, Bengaluru, ₹500 budget |

This is a public demo account on the live site, with no real data in it. You can also sign up with any email; nothing is sent to it.
For MCP tests, no login is needed: get a token as shown in [Connect an MCP client](#connect-an-mcp-client).

## Run it

You need Node 22 or newer. No database or API key is needed to start.

```
npm install
npm run dev
```

Open http://localhost:5173. The API and MCP server run on http://localhost:8787.

### Load the official dataset

The repo ships with a generated stand-in dataset so it runs straight away. Replace it with the official one:

```
npm run data:fetch
npm run data:check
npm run db:reset
```

Stop `npm run dev` before `db:reset`. `data:fetch` downloads the zip; if that fails, use `npm run data:fetch -- path/to/file.zip`.
`data:check` prints how each column was mapped, and exits with an error if a required one wasn't recognised.

### Use an LLM

Copy `.env.example` to `.env`, set `LLM_API_KEY`, and restart. Gemini is the default; Groq and OpenRouter settings are in the same file.
Without a key, Genie uses a built-in rule-based planner that handles common requests.

### Commands

| Command | What it does |
|---|---|
| `npm run dev` | API, MCP server and web app, with reload |
| `npm test` | Tests, on an in-memory database |
| `npm run eval` | Runs the intents end to end and updates the results below |
| `npm run token -- veg Bengaluru 500 peanut,dairy` | Prints a test token (server must be running) |
| `npm run mcp:demo` | Walks through the MCP tools with a real client |
| `npm run build` then `npm start` | Production mode, everything on port 8787 |

## Connect an MCP client

Get a token in one of two ways:

- **Your account**: log in, open Profile, choose "Create MCP token".
- **Test user**: `npm run token`, or call the endpoint directly:

```
curl -X POST http://localhost:8787/api/eval/token -H "Content-Type: application/json" -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. The token lasts 24 hours.

**MCP Inspector**: run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter `http://localhost:8787/mcp`, and add the header `Authorization: Bearer <token>`.

**Cursor**, in `.cursor/mcp.json`:

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:8787/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop**, in `claude_desktop_config.json`, through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "http://localhost:8787/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer <token>" }
} } }
```

### Tools

| Tool | Purpose |
|---|---|
| `search_restaurants` | Open restaurants with matching dishes. Filters: query, cuisine, diet, allergens, price, spice, rating, ETA |
| `get_menu` | One restaurant's dishes that this user can eat |
| `add_to_cart` | Add, set a quantity, remove (quantity 0) or swap (`replace_dish_id`) |
| `view_cart` | Cart, limits and problems |
| `preview_order` | Checks everything again and returns a `confirmation_id` |
| `place_order` | Needs that `confirmation_id` |
| `track_order`, `cancel_order` | Status, and cancelling before the kitchen starts |

Errors come back as `{"error":{"code","message"}}`. For totals above ₹2,000 or above the user's budget, `place_order` returns
`SECOND_CONFIRMATION_REQUIRED` with a new id, and places the order only when called with that one.

## Eval results

`npm run eval` boots the real server, creates a fresh user per intent through `/api/eval/token`, chats with Genie over HTTP, and judges the orders in the database.

### Built-in planner

<!-- eval:planner -->
| Metric | Result |
|---|---|
| Engine | built-in planner (no LLM) |
| Dataset | **stand-in** (generated, not the official one) |
| Date | 2026-12-26 |
| Task success | 40/40 (100%) |
| Constraint violations | 0 |
| Tool calls per task | 4.6 |
| Latency per turn | 65 ms average, 107 ms p95 |
| Tokens per task | 0 |
| Total cost | $0, no LLM used |

No failures in this run.
<!-- /eval:planner -->

The table shows the most recent run. "Dataset" says whether it used the official intents or the stand-in ones.
The planner was tuned by hand, so its score says little about new requests. The LLM score is the one that matters.

### With an LLM

<!-- eval:llm -->
| Metric | Result |
|---|---|
| Engine | gemini-3.5-flash-lite |
| Dataset | official |
| Date | 2026-12-27 |
| Task success | 38/40 (95%) |
| Constraint violations | 0 |
| Tool calls per task | 2.9 |
| Latency per turn | 3863 ms average, 8783 ms p95 |
| Tokens per task | 11082 |
| Total cost | $0 on the Gemini free tier (about 443,000 tokens) |

Failures:

- `5` order 10 paneer biryanis for the office: never reached a preview above the limit
- `10` chinese food, I am allergic to soy: neither refused nor offered an alternative
<!-- /eval:llm -->

### One failure and the fix

"I want chicken 65" produced **20 × Chicken Fried Rice for ₹5,200**. The parser took 65 as a quantity and capped it at 20.
The preview and the second confirmation above ₹2,000 meant nothing could be ordered by accident, but the answer was still wrong.
Now a number above 20 is treated as part of the dish name, and a test covers it.

## Deploy

1. Create a free Postgres database at Neon or Supabase and copy its connection string.
2. Push this repo to GitHub.
3. On Render, choose New > Blueprint and pick the repo. `render.yaml` sets up the service.
4. Set `DATABASE_URL` and `LLM_API_KEY` when asked. The catalogue loads on first start.

Any Docker host works too. The server is one long-running process, so serverless platforms such as Vercel don't suit it.
Voice input needs HTTPS (or localhost) and a browser with speech recognition, such as Chrome.

## Feature status

| Feature | Status | Where |
|---|---|---|
| M1 Auth and profile | Done | `server/src/services/auth.ts` |
| M2 Commerce API and order simulator | Done | `server/src/services/catalogue.ts`, `orders.ts` |
| M3 MCP server, 8 tools | Done. Tested with MCP Inspector and the official SDK client. Not tested in Claude Desktop or Cursor | `server/src/mcp/server.ts` |
| M4 Genie agent | Done | `server/src/genie/` |
| M5 Guardrails in code | Done | `server/src/domain/safety.ts`, `services/orders.ts`, `genie/toolbox.ts` |
| M6 Evals | Done: all 40 official intents, 38 passed | `scripts/eval.ts` |
| G1 Streaming and tool trace | Done | `web/src/Home.tsx` |
| G2 "My usual" from past orders | Done | `server/src/services/memory.ts` |
| G3 Live order tracking (SSE) | Done | `GET /api/events` |
| Bonus: Hinglish | Done | `server/src/genie/understand.ts` |
| Bonus: group orders by shared link | Done | `server/src/services/group.ts` |
| Bonus: suggestions by time of day | Done. Weather is not used | `server/src/services/memory.ts` |
| Bonus: voice in and out | Built, not tested on a real microphone | `web/src/speech.ts` |

## AI usage log

This project was built with an AI assistant, Claude.

| Area | What the AI did | What I did |
|---|---|---|
| Design and code | Proposed the architecture and wrote the code, tests and docs | Gave the brief and the requirements, and ran the project locally |
| Dataset | Wrote the importer | Loaded the official dataset and checked the column mapping |
| MCP testing | Gave the steps | Ran the tools by hand in MCP Inspector, including a fake confirmation id and an over-budget order |
| Evals | Wrote the runner, read the transcripts, and suggested and wrote the fixes | Ran all 40 intents twice against Gemini (35, then 38 passed) |
| Deployment | Wrote the Dockerfile and `render.yaml`, and fixed a crash on dropped database connections | Set up GitHub, Neon and Render, and tested the live site |

At run time, Genie uses `gemini-3.5-flash-lite`. The MCP server uses no AI model.

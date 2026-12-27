# Architecture

```
 Browser (React)          Claude, Cursor, Inspector
   |  chat (SSE)                    |
   v                                |
 Genie                              |
   LLM loop or planner              |
   Toolbox gates                    |
   |  MCP client, user's token      |
   +---------------+----------------+
                   v
            /mcp  (8 tools, bearer token per user)
                   v
        Services: catalogue, cart, orders      <---  REST API for the web app
                   v
        Safety rules (domain/safety.ts)
                   v
        Postgres (Neon in production, PGlite locally)
```

Genie has no private route to the data for ordering. It is an ordinary MCP client, so any rule that protects Twiggy from an outside agent also protects it from Genie.

## Trade-offs

| Choice | What it gives | What it costs |
|---|---|---|
| Genie calls its own server over MCP | One set of rules for every agent | An extra local network hop per tool call |
| Confirmation ids and a second yes | No order without a preview of that exact cart | One more message for large or over-budget orders |
| Strict reading of allergens and diet | Missing or conflicting data never reaches the user | Some safe dishes are hidden |
| No restaurant descriptions in MCP results | Injected text can't reach a model | Agents can't use harmless descriptions either |
| A small free model | No cost, about 4 seconds per turn | Less reliable than a larger model: 38 of 40 |
| One long-running server | Simple live updates and order simulator | Needs shared messaging before it can scale out |

## Decisions

**One Postgres dialect everywhere.** Without `DATABASE_URL` the app uses PGlite, which is Postgres compiled to WebAssembly. Nothing to install, same SQL. The tests run on both.

**Stateless MCP.** Each POST authenticates its bearer token and gets a server object closed over that one user. A tool can't name another user, because no tool takes a user id.

**Tokens and passwords.** Tokens are 256-bit random values, and only their SHA-256 is stored. Passwords use scrypt. The web session is an httpOnly, SameSite=Lax cookie.

**ETA** is prep time plus 3 minutes per km (20 km/h) of straight-line distance. For a cart it uses the slowest dish. Without exact coordinates, the user is placed at the centre of their city's restaurants.

**Prices are all-inclusive.** There are no extra fees, so "under ₹300" has one meaning.

**The simulator stores its next step in the database** (`orders.next_at`). A restart or a sleeping host catches up on the next tick or the next `track_order`.

## Guardrails

| Risk | Rule in code |
|---|---|
| Allergen | `checkDish()` runs on search, menu, add, view, preview and place. Allergens come from the data **and** the dish name. Missing allergen data counts as unsafe for users with allergies |
| Diet | The stricter of the veg flag, the name and the allergens wins, so "Chicken Tikka" marked veg is non-veg |
| Limits stated in chat | Parsed by code and added to every tool call, then stored on the cart. They can only tighten the profile |
| Ordering without consent | See below |
| Above ₹2,000 or over budget | The first confirmation is used up and a second id is issued. No single call can place the order |
| Injected restaurant text | MCP tools never return descriptions, so there is nothing to obey. Names are cleaned, and instruction-like names are replaced |
| Closed restaurant, changed price | Checked again inside the transaction that places the order |

### Why the confirmation id lives in code

A prompt that says "always confirm" is a request, and a model can be talked out of it. The id makes it a precondition:

- `preview_order` stores a random id with the user, the expiry time and a hash of the exact cart, prices, limits and address.
- `place_order` locks the cart, checks all of that again, and marks the id used in the same transaction as the order. Two calls at once place one order.
- Any change to the cart makes the id useless, so what is ordered is what was shown.

Genie adds one more step. `place_order` runs only when the user's message is a bare yes **and** the preview was shown in the turn just before. Then code places the order; the model isn't involved. "Yes but make it two" is not a yes.

**The limit of this design:** with an outside assistant, the server can prove a preview was made, not that a person saw it. A careless client could call `preview_order` and `place_order` back to back. The tool descriptions and the `destructiveHint` annotation ask clients to check with the user. MCP elicitation would close the gap for clients that support it.

### How Genie decides to ask or act

`shouldAsk()` in `genie/understand.ts` is code, so both engines behave the same:

- If the message gives anything to search on (dish, cuisine, spice, price, time, rating), **act**. A wrong guess is cheap, because the preview comes before any money.
- If it gives nothing ("I'm hungry"), **ask one question**. The LLM gets no tools for that turn, so asking is all it can do. If the user has a usual order, the LLM keeps its tools and may offer it.
- If it has asked already, **act** on sensible defaults.

It also asks when a choice would destroy something, such as replacing a cart from another restaurant.

## Genie's two engines

`genie/llm.ts` is a plain tool-calling loop for any OpenAI-compatible API. `genie/planner.ts` is a rule-based planner that needs no key. It keeps tests free and repeatable, and answers when the LLM is down (the chat says so). The evals turn that fallback off, so LLM failures count.

Both call tools through `genie/toolbox.ts`, where the gates are. The tests include a scripted LLM that tries to order without a yes, invent ids, cancel unasked and drop an allergy.

## What the LLM evals changed

The first full run on the official intents, with `gemini-3.5-flash-lite`, scored 35 of 40 with no constraint violations. Reading the transcripts showed:

- **Replies cut off mid-sentence** (intents 25 and 38), one of them while explaining an allergy. Code now detects an unfinished reply, asks the model once more, and finishes it with a fixed sentence if that fails too.
- **A silent switch of restaurant.** Asked for "Spice House 7", which the search did not find, the model ordered from "Spice Kitchen 79" without saying so. The eval had passed it. The toolbox now blocks a dish from a different restaurant than the one named, and the eval checks for it.
- **Hinglish replies to English messages.** The prompt now says which language to use, decided by code.
- **An eval that was too strict** (intents 15, 20 and 29). It failed Genie for not ordering, without checking whether the city sells that dish. It now checks the catalogue, and still fails Genie if the dish was available.

## Data model

```mermaid
erDiagram
  users ||--|| profiles : has
  users ||--o{ tokens : has
  users ||--o| carts : has
  users ||--o{ orders : places
  users ||--o{ confirmations : gets
  users ||--o{ conversations : has
  restaurants ||--o{ dishes : sells
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : "is in"
  orders ||--|{ order_items : contains
  orders ||--|{ order_events : logs
  confirmations |o--o| orders : "is used for"
```

`users`, `profiles`, `tokens`, `restaurants`, `dishes`, `carts` (one per user, with chat limits), `cart_items`, `confirmations`, `orders`, `order_items` (name and price copied at order time), `order_events`, `conversations`. Money is stored in integer paise.

## Known limits

- Live events use an in-process emitter, and the rate limiter is per process. Several instances would need Redis or Postgres LISTEN/NOTIFY.
- `POST /api/eval/token` is open because the brief requires it. It only creates empty users. Set `EVAL_TOKEN_ENABLED=false` after judging.
- Hiding dishes with hostile names is pattern-based and can miss some. The code gates don't depend on it.
- A group order follows the host's diet and allergies for everyone. Guests can't add rules of their own.
- MCP auth is a bearer token, not OAuth, so assistants that accept only OAuth connectors need a bridge such as `mcp-remote`.

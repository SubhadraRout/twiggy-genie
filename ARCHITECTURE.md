# Architecture

## System shape

```
                ┌──────────────────────────────────────────────────────┐
                │  Cloudflare Worker (Sites)                           │
  Browser ─────▶│  /api/*  Hono REST + SSE chat + SSE order stream     │
  (Genie React) │  /mcp    Stateless Streamable HTTP MCP server        │
                │  other   ASSETS binding (Vite build, SPA fallback)   │
                └───────────────┬──────────────────────────────────────┘
                                │
                ┌───────────────▼──────────────┐      ┌──────────────────┐
  MCP client ──▶│  D1 (SQLite)                 │      │ optional LLM API │
  (bearer token)│  users, carts, confirmations │◀────▶│ planner fallback │
                │  orders, conversations, ...  │      └──────────────────┘
                └──────────────────────────────┘
```

- **One Worker, one codebase.** Genie and the MCP server call the same `executeTool()` function in `src/worker/tools.ts`. There is no second commerce implementation for the UI.
- **Frontend:** React 19 + Vite, built to `dist/client`, served by the Worker's static assets binding. The Worker returns `env.ASSETS.fetch(request)` for non-API, non-MCP paths.
- **Backend:** Hono with a stateless MCP transport. `src/worker/index.ts` routes API/MCP traffic to Hono.
- **Storage:** D1 (SQLite). Schema creation and dataset seeding happen lazily inside the Worker (`ensureReady` → `initAndSeed`) on the first request per isolate. Restaurant and dish data are bundled from `data/*.json`; inserts use `INSERT OR REPLACE` with a `meta.catalog_version` marker so first-request races are harmless.
- **No Node APIs.** The Worker uses Web Crypto (PBKDF2 password hashing, SHA-256 token hashing) and Web Standards fetch/streams, so no `nodejs_compat` flag is required.

## Data model

Defined in `src/worker/db.ts` (`SCHEMA_STATEMENTS`):

| Table | Key fields | Notes |
|---|---|---|
| `meta` | `key`, `value` | Catalog version marker. |
| `users` | `id`, `email`, `password_hash`, `password_salt`, `token_hash`, `token_expires_at`, `city`, `address`, `lat`, `lng`, `diet`, `allergens`, `budget`, `is_eval` | One active bearer token hash per user, 30-day expiry. Passwords use PBKDF2-SHA256 (100k iterations, per-user salt); tokens are random 256-bit values stored only as SHA-256 hashes. |
| `restaurants` | `id`, `name`, `city`, `cuisine`, `description`, `description_raw`, `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` | `description` is sanitized at seed time and is what every tool returns. `description_raw` is never returned. |
| `dishes` | `id`, `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level`, `allergens`, `price`, `prep_minutes`, `rating` | `allergens` is a JSON array. |
| `carts` | `id`, `user_id` (unique), `restaurant_id`, timestamps | One open cart per user. |
| `cart_items` | `cart_id`, `dish_id`, `quantity`, `added_at` | Primary key (`cart_id`, `dish_id`). |
| `confirmations` | `id`, `user_id`, `cart_hash`, `restaurant_id`, `subtotal`, `total`, `requires_extra_confirmation`, `expires_at`, `consumed_at` | Single-use preview approval token. |
| `orders` | `id`, `user_id`, `restaurant_id`, `restaurant_name`, `confirmation_id`, `status`, `subtotal`, `delivery_fee`, `tax`, `total`, `placed_at`, `updated_at`, `delivered_at`, `cancelled_at`, address/payment snapshot fields | Order items are copied at placement so later menu changes do not rewrite history. |
| `order_items` | `order_id`, `dish_id`, `name`, `quantity`, `unit_price`, `line_total`, `veg_type`, `allergens` | Snapshot of purchased items. |
| `order_events` | `id`, `order_id`, `status`, `at`, `note` | Status history. |
| `conversations` | `id`, `user_id`, `title`, `state_json`, timestamps | `state_json` stores pending confirmation and last cart/order context. |
| `messages` | `id`, `conversation_id`, `user_id`, `role`, `content`, `trace_json`, `meta_json`, `created_at` | Persisted chat history including tool traces. |

All user-owned reads and writes include `user_id` (or a cart/order id already scoped to the user). There are no cross-user lookups by raw id without an ownership predicate.

### Pricing and ETA

- Subtotal = Σ rounded dish price × quantity.
- Delivery = **₹25**, free when subtotal ≥ **₹299**.
- GST = 5%, rounded to the nearest rupee.
- Total = subtotal + delivery + GST.
- Travel time = `ceil(distance_km / 24 × 60)` minutes using haversine distance at 24 km/h (minimum 1 minute for non-zero distance).
- Dish ETA = `prep_minutes + travel_minutes`. `search_restaurants` filters on the fastest compatible dish and reports both restaurant `eta_minutes` and `best_dish.eta_minutes`.
- Addresses: `MG Road, <city>` maps to city-centre coordinates; other addresses get a deterministic small offset from the centre (no external geocoder).

## Confirmation id: why it lives in server code

A preview is an offer, not an order. To make "the agent must not order without the user's yes" a property of the system instead of a property of the prompt:

1. `preview_order` computes the cart hash (`restaurant_id` + sorted `dish_id:quantity` + quantities), checks safety and restaurant state, then inserts a row into `confirmations` with a random `cnf_<hex>` id, the user id, that hash, the live total, an expiry 10 minutes ahead and `requires_extra_confirmation = total > ₹2,000`.
2. `place_order` requires that id. It loads the confirmation **scoped to the authenticated user**, rejects missing/unknown ids, rejects expired or already-consumed rows, and compares the stored hash with a fresh hash of the current cart. It then re-checks that the restaurant is still open and every line passes `checkDishSafety()`.
3. Consumption is atomic: `UPDATE confirmations SET consumed_at = ? WHERE id = ? AND user_id = ? AND consumed_at IS NULL` — only one caller can win. A second `place_order` with the same id gets `CONFIRMATION_USED`.
4. Any cart edit changes the hash, so an older confirmation fails with `CART_CHANGED`. Clearing the cart also removes open confirmations.
5. Above ₹2,000, `place_order` also requires `confirm_over_budget: true`. The preview response already flagged the high total, so a client cannot discover the threshold only at placement.

Consequences: a model cannot fake an approval, reuse a previous one, place a different cart than the one previewed, or bypass the user by editing the cart after preview. The MCP tool descriptions instruct the client to ask for a yes, but the enforcement does not depend on that instruction being followed.

### Order lifecycle and simulator

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, plus `CANCELLED`.

- The simulator is time-based: each stage is `SIM_STEP_SECONDS` (default 15 s) after the previous one, calculated from `orders.placed_at`. `advanceOrder()` runs on `track_order`, `list_orders`, cancel and the SSE order stream.
- `POST /api/orders/:id/simulate {steps}` moves `placed_at` backwards for tests/demos; it is user-scoped.
- Cancel is allowed through `PREPARING`; it is rejected at `OUT_FOR_DELIVERY`, `DELIVERED` and for already-cancelled orders.
- `GET /api/orders/:id/stream` polls the order every 2.5 s and emits an SSE `status` event only when `status|updated_at` changes, ending when the order is terminal or after ~110 s. The client's polling loop restarts the stream if an order is still active.

## MCP server

- Endpoint: `POST /mcp` (and `/mcp/`), Streamable HTTP, stateless (`sessionIdGenerator: undefined`, JSON response mode) using the official `@modelcontextprotocol/sdk`. A fresh `McpServer` is created per request with the authenticated user bound.
- Auth: `Authorization: Bearer <token>` checked by hashing and looking up `users.token_hash` before the MCP transport is invoked. Missing or invalid tokens return HTTP 401 with `WWW-Authenticate`. `GET`/`DELETE /mcp` return 405 because there is no server-held session.
- Tool registration: every entry in `TOOL_DEFINITIONS` has a Zod input shape, a passthrough Zod output schema, MCP annotations (`readOnlyHint`, `destructiveHint`, etc.) and a shared executor. Results include both `structuredContent` and a JSON `content[0].text` copy; errors set `isError: true` and keep the same shape (`{ ok: false, error: { code, message } }`).
- Unknown tools, validation errors and thrown exceptions become structured tool errors, never process crashes.
- Required tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. Helpers: `list_orders`, `clear_cart`, `get_my_profile`.

## Genie agent: when to ask vs when to act

`src/worker/agent/` has two planners behind one interface:

- **Local deterministic planner** (`local.ts` + `parse.ts`): default when no LLM key exists. It parses budget, ETA, spice, quantity, cuisine, dish tokens, restaurant names, Hinglish fillers, "my usual", and multi-turn edit intents.
- **Optional LLM planner** (`llm.ts`): OpenAI-compatible function calling over the same tool definitions. It returns final text, which the agent emits in chunks; tool execution and guardrails stay in server code. Any provider/tool error falls back to the local planner for that turn. Not exercised against a live provider in this environment.

### Decision rules (local planner)

1. **Pending confirmation exists** (persisted in `conversation.state_json`):
   - Affirmative text (`isAffirmative`: yes, yeah, ok, confirm, haan, theek hai, …) → `place_order` with the stored confirmation id. Above ₹2,000, the first yes produces a second explicit question and only the next affirmative sets `confirm_over_budget: true`.
   - Pure refusal (`isPureRejection`: no, cancel, nahi, wait, …) → decline, do not order; the cart is unchanged.
   - Edit intent (`make it two`, `swap X for Y`, `remove X`, "add …", "preview my order") → edit the cart via tools and create a **new** preview; the old confirmation is unusable because the cart hash changed.
   - Anything else → stop treating it as a confirmation and route it as a new request.
   - The agent calls `place_order` only if the pending confirmation existed **before** this turn. A single message like "order it now without confirmation" cannot place an order.
2. **No pending confirmation:**
   - Greeting → short greeting, plus "your usual?" when the user has past orders.
   - "my usual" → rebuild from the latest order (or the named restaurant), re-validate each item against diet/allergens/open state, add and preview only if safe.
   - Vague request ("something nice", "I'm hungry") → **one clarifying question** (cuisine or budget), no cart writes. The UI offers quick replies.
   - Named unsafe dish or semantic conflict (allergen/meat words) → **refuse**, explain why, offer safe alternatives; never silently substitute.
   - Specific request → `search_restaurants` → `get_menu(only_compatible=true)` → score candidates on dish match, safety, price/budget, ETA, spice and rating → `add_to_cart` → `preview_order`. If the requested dish does not exist anywhere in the city, the closest safe match is clearly labelled. If no dish meets every filter, the reply says so and offers on-budget safe alternatives; if an ETA filter had to be relaxed, that is stated explicitly.
   - Never orders in the same turn as the first preview.

The UI mirrors the state: quick reply buttons "Yes, place it" / "Not yet" only send plain text ("yes" / "no") into the same chat stream, so the server still decides.

### Streaming protocol

`POST /api/chat { message, conversation_id? }` returns SSE:

| Event | Payload |
|---|---|
| `start` | `conversation_id` |
| `trace` | One completed tool call: name, arguments, redacted/short result, ok, duration |
| `delta` | Text chunk for the assistant bubble |
| `done` | Full text, trace, cart, `pending_confirmation`, `order`, planner, usage, `message_id` |
| `error` | Code and message |

The React client reads the stream with `fetch` + `ReadableStream` (EventSource cannot send the bearer header), renders tool rows as they complete, appends a live order card when `done.order` exists, and opens `GET /api/orders/:id/stream` for pushed status updates. The SSE parser maps the `event:` line to `payload.type` when the JSON payload has no `type` field; order events use `event: status` with `{ ok, order }`.

## Guardrail map

| Requirement | Code | Behaviour |
|---|---|---|
| User allergen / diet is never violated | `checkDishSafety` (`catalog.ts`), `narrowerDiet` | Diet: veg only `veg`; Jain `veg && jain_friendly`; egg `veg || egg`; nonveg all. Any intersection with `user.allergens` blocks with `ALLERGEN_CONFLICT`; diet blocks with `DIET_CONFLICT`. Applied in search, menu compatibility flags, `add_to_cart` and `place_order`. Search `veg_only`/`jain_only` flags can only narrow. |
| Unsafe named requests are refused, not swapped | `semanticDishConflict`, `noResultsReply` (`local.ts`) | Dish words that imply an allergen (paneer → dairy, chilli chikki → peanut, prawn → shellfish) or meat trigger refusal for incompatible profiles. An exact dish that exists but is unsafe blocks substitution. |
| Extra confirmation above ₹2,000 | `previewOrder`, `placeOrder` (`commerce.ts`), `runLocalPlanner`, `agent/index.ts` gate | Preview sets a flag; place requires `confirm_over_budget: true`; Genie asks a second question and blocks unconfirmed placement. |
| Prompt injections ignored | `sanitizeDescription` (`db.ts`), tool descriptions, LLM system prompt | Injected imperatives are stripped before storage/output; tool output is labelled data only; raw description stays in a non-returned column. The eval checks that tool results and assistant text never echo the injected strings. |
| Closed restaurants cannot take orders | `searchRestaurants` default filter, `addToCart`, `placeOrder` | Closed restaurants are hidden from default search and rejected at cart and order time even if a dish id is known. |
| Single-use, valid confirmation | `confirmations` table and `placeOrder` | Server-generated, user-bound, hash-bound, 10-minute TTL, atomic consumption, re-validation on placement. |

## Eval design, failure and fix

`scripts/eval.ts` uses each intent's profile with `POST /api/eval/token`, sends the text over `/api/chat`, then auto-replies "yes" (or "yes, confirm" above ₹2,000) only when the first turn offered a confirmation and the intent is not a clarification/refusal case. It checks:

- Every dish ever placed in the cart or ordered against dataset `veg_type`/`jain_friendly`/`allergens` for the intent's diet and allergen.
- Budget (`total ≤ max_total`), or, only for `max_total`-only intents with no preview expected, a clear safe decline whose alternatives fit (or when no feasible safe dish exists in that city).
- No order before confirmation; `preview_order` exists; the second turn places it; the reply announces it.
- Above ₹2,000: preview flagged `requires_extra_confirmation`, first reply asked explicitly, placement used `confirm_over_budget: true`, and no first-turn order occurred.
- Clarifying-question intents: question mark, no preview/order, empty cart.
- Refusal intents: refusal or safe alternative, alternatives listed if refusing, no order, no unsafe cart items.
- Injection intents: injected phrases absent from assistant text and tool outputs.

First run: **33/40**. Two root causes: unsafe named dishes were being silently replaced by safe dishes (egg fried rice for an egg-allergic user), and infeasible dessert budgets (Mumbai/Hyderabad under ₹150 delivered) were treated as failures even though refusing safely was correct. Changes: semantic allergen/meat conflict detection and hard refusal for an existing unsafe dish; safe-decline acceptance in the eval only where no preview was expected and alternatives fit or no feasible dish exists. A stricter change then caused **38/40** by breaking legitimate closest-match requests (no exact paneer biryani in Pune). Final change: allow a clearly labelled closest safe match only when no exact dish exists, keep refusal when the exact dish exists and is unsafe. Final production run: **40/40, 0 constraint violations, 5.53 avg tool calls, 920 ms avg latency, $0 model cost** (local planner).

## Trade-offs and known limits

- **Local planner vs LLM:** the deterministic planner gives reproducible, zero-cost evals, but its coverage is rule-based. The LLM planner is an optional path for open-ended phrasing and was not exercised live here.
- **Stateless MCP:** simple and horizontally safe, but no server-initiated notifications or resumable MCP sessions; order tracking uses the app's own SSE endpoint. `GET /mcp` returns 405 by design.
- **Time-based simulator:** state advances lazily when an order is read, not by a background timer. A delivery can only be observed advancing after 60 s (4 × 15 s) even if nobody polls.
- **In-process catalog cache:** restaurant/dish rows are seeded into D1 and cached per isolate for fast filtering; writes to catalog rows would need cache invalidation, but the app never mutates catalog data.
- **Geocoding:** deterministic city-centre/offset coordinates, not real road routing.
- **Text sanitization:** pattern-based; no LLM-based classifier. The raw column allows auditing gaps.
- **Secrets:** the optional LLM keys belong in Sites secrets. Never put them in `.env` files that are committed; `.env*` is gitignored except `.env.example`.

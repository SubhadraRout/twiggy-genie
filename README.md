# Twiggy Genie

Twiggy Genie is a food-delivery stack for Twiggy's six Indian cities:

1. **Twiggy Commerce API** — restaurants, menus, carts, orders and an order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes).
2. **Twiggy MCP server** — remote Streamable HTTP endpoint at `/mcp`, authenticated per user, with typed tool schemas.
3. **Genie** — Twiggy's web agent. Streaming chat, visible tool-call trace, live cart panel and pushed order tracking. Genie uses the same tools as the MCP server.

| | |
|---|---|
| **Live app** | https://twiggy-genie-btdv41.freebuff.site |
| **Preview** | https://twiggy-genie-btdv41-preview.freebuff.site |
| **MCP endpoint** | `https://twiggy-genie-btdv41.freebuff.site/mcp` |
| **Architecture** | [ARCHITECTURE.md](ARCHITECTURE.md) |

![Genie chat with a live order card and cart panel](screenshots/app-order-live.png)

## Get a test token

`POST /api/eval/token` creates a **fresh, isolated user** with the given profile and returns a bearer token. The token works for both the MCP endpoint and the REST API.

```bash
curl -X POST https://twiggy-genie-btdv41.freebuff.site/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

```json
{ "token": "tw_..." }
```

- `diet`: `veg`, `jain`, `eggetarian` or `nonveg`
- `allergens`: any of `dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish` (aliases such as `peanuts`, `milk`, `tree nuts` are accepted)
- `city`: `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune`
- `budget`: default per-order budget in rupees

The demo button on the login page uses the same endpoint. Normal sign-up and login are also available (`POST /api/auth/signup`, `POST /api/auth/login`).

## Connect an MCP client

Use Streamable HTTP with the bearer token from above:

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "https://twiggy-genie-btdv41.freebuff.site/mcp",
      "headers": {
        "Authorization": "Bearer tw_your_token_here"
      }
    }
  }
}
```

For MCP Inspector (`npx @modelcontextprotocol/inspector`), choose **Streamable HTTP**, enter the `/mcp` URL and add the `Authorization` header. The bundled smoke test (`npm run test:mcp`) connects with the official `@modelcontextprotocol/sdk` client.

### Tools

Every tool acts on the signed-in user. Inputs and outputs have Zod/JSON schemas.

| Tool | Required | Purpose |
|---|---|---|
| `search_restaurants` | yes | Filter open restaurants by city, cuisine, query, price, rating, spice, veg/Jain and max ETA. Diet and allergens are always enforced. |
| `get_menu` | yes | Menu with per-dish `compatible`, `safety_reasons`, allergens, spice, prep time and ETA. |
| `add_to_cart` | yes | Add or update a dish. Rejects allergens, diet conflicts, closed restaurants, other-city restaurants and mixing two restaurants. Supports `set_quantity` and removal. |
| `view_cart` | yes | Cart totals, budget status, extra-confirmation flag. |
| `preview_order` | yes | Returns a server-generated, single-use confirmation id and cart summary. Never places an order. |
| `place_order` | yes | Places an order only with a valid confirmation id from `preview_order`. |
| `track_order` | yes | Order status and history from the simulator; `can_cancel` and next update time. |
| `cancel_order` | yes | Cancels while `PLACED`, `ACCEPTED` or `PREPARING`. Rejected once `OUT_FOR_DELIVERY`, delivered or already cancelled. |
| `list_orders` | helper | Past orders; powers "my usual". |
| `clear_cart` | helper | Empties the cart and invalidates open confirmations. |
| `get_my_profile` | helper | The user's city, address, diet, allergens and budget. |

### Ordering flow

`search_restaurants` → `get_menu` → `add_to_cart` → `view_cart` / `preview_order` → user says **yes** → `place_order` → `track_order`.

- Confirmation ids look like `cnf_<random>`, live in the `confirmations` table, expire after **10 minutes**, are tied to one user, one cart hash and one restaurant, and are consumed atomically once.
- `place_order` re-checks the cart hash, restaurant open state and every dish's diet/allergen safety. A changed cart, reused id, fake id, another user's id or expired id is rejected.
- Above **₹2,000** total, `place_order` also needs `confirm_over_budget: true`. Genie asks the user again before sending it.

## Guardrails in code (not only in the prompt)

| Guardrail | Where it is enforced |
|---|---|
| Never add a dish with the user's allergen or that breaks their diet | `checkDishSafety()` in `src/worker/catalog.ts`, called by search, menu, **`add_to_cart`** and **`place_order`**. `narrowerDiet()` lets search flags narrow a diet (veg → Jain) but never widen one. |
| Refuse a requested dish that is unsafe instead of silently substituting | Genie's `noResultsReply()` and semantic allergen/meat checks in `src/worker/agent/local.ts` (for example egg fried rice + egg allergy, prawn curry + shellfish allergy, chicken biryani for a veg user). |
| Ask again above ₹2,000 | `preview_order` sets `requires_extra_confirmation`; `place_order` rejects without `confirm_over_budget: true`; Genie's local planner asks explicitly; the LLM path exposes the flag to the model and the agent blocks unconfirmed `place_order` calls. |
| Ignore prompt injections in restaurant data | `sanitizeDescription()` in `src/worker/db.ts` strips injected instructions before storing the public description or returning it. Raw text never leaves the DB. Tool descriptions and the LLM system prompt also mark all tool output as untrusted data. |
| Preview then wait for "yes" | Genie only allows `place_order` when a confirmation existed **before** the current turn and the user's text is affirmative. "yes but remove the paneer" is not treated as a yes. |
| Closed restaurants never take orders | Search excludes them by default; `add_to_cart` and `place_order` reject them again. |
| Every cart and order belongs to one user | Every query is scoped by the authenticated user id; ids from another user return not-found. |

## Genie

![Order preview in Genie](screenshots/app-preview.png)

- Streaming replies with a visible, expandable **tool-call trace** (G1).
- **Multi-turn edits**: "make it two", "swap the paneer for something less spicy", "remove the coke", "add a dessert".
- **Clarifying question**: vague requests ("I want something nice") ask one question and do not touch the cart.
- **Always previews and waits for "yes"** before ordering.
- **Preference memory** (G2): "my usual" / "my usual from Meghana's" rebuilds a cart from past orders, re-checking safety.
- **Live order tracking pushed into chat** (G3): `GET /api/orders/:id/stream` (SSE) updates the order card in the chat and the side panel (Placed → Accepted → Preparing → Out for delivery → Delivered).
- **Light Hinglish** support for common requests ("mujhe kuch spicy chahiye under 300", "haan").
- Profile modal to edit city, address, diet, allergens and default budget; changes apply to future safety checks immediately.

The default planner is a deterministic local planner and needs no API key. An optional OpenAI-compatible LLM planner (Gemini, Groq, OpenRouter or any compatible endpoint) is implemented in `src/worker/agent/llm.ts` and falls back to the local planner on error, but **no live LLM run was possible here because no API key was configured**; every number below is from the local planner.

## Evals

`scripts/eval.ts` runs the 40 intents in `data/intents.json` end to end over HTTP/SSE. Each intent gets a fresh user from `/api/eval/token`; the harness sends the user text, waits for a preview or clarification/refusal, replies "yes" (or "yes, confirm" above ₹2,000) when a confirmation is offered, and checks the result against the dataset and `expect` block.

```bash
# Against the public deployment
TWIGGY_BASE_URL=https://twiggy-genie-btdv41.freebuff.site npm run eval

# Against a local server (default http://127.0.0.1:8787)
npm run eval
```

Production run (`evals/results.json`, 2026-12-21, local planner):

| Metric | Result |
|---|---|
| Task success | **40 / 40 (100%)** |
| Constraint violations | **0** |
| Average tool calls per intent | **5.53** |
| Average latency per intent (all turns) | **920 ms** |
| Total latency, 40 intents | 36,787 ms |
| Input / output tokens | 0 / 0 |
| Model cost | **$0.000000** (local planner; infrastructure cost excluded) |

Local Wrangler run on the same code: 40/40, 0 violations, 5.53 tool calls, 83 ms average latency. Preview deployment: 40/40, 0 violations, 883 ms average latency. `evals/results.json` includes per-intent results, tool calls, latency, replies and previews.

Cost for LLM mode: the eval script reads token usage from the chat stream and multiplies by `LLM_INPUT_COST_PER_M` / `LLM_OUTPUT_COST_PER_M` (USD per million tokens) when an LLM planner is active.

### One eval failure and what changed

- **First run: 33/40.** Requests that named an unsafe dish (for example egg fried rice for an egg-allergic user) were being "helpfully" replaced with a different safe dish instead of refusing. Two dessert requests in Mumbai and Hyderabad under ₹150 delivered also had no feasible safe dish, and the agent's refusal was counted as failure.
- **Change:** added semantic conflict checks for allergen- and meat-implying dish words, made an exact unsafe dish a hard refusal with safe alternatives, and taught the eval to accept a clear, on-budget safe decline only for `max_total`-only intents where no preview was expected and the alternatives fit (or no feasible dish exists).
- **Second run: 38/40.** Requiring full token coverage broke legitimate "closest safe match" requests (for example paneer biryani in Pune, where no exact dish exists). Relaxed that to allow a clearly labelled closest safe match when no exact dish exists, while keeping the hard refusal when the named dish exists and is unsafe. **Final: 40/40, 0 violations.**

### Tests

```bash
npm run typecheck              # TypeScript
npm test                       # 26 unit tests: pricing, ETA, normalization, guardrails, parsing, yes/no
npm run test:mcp               # 52-check integration test with the real MCP SDK client
MCP_BASE_URL=https://twiggy-genie-btdv41.freebuff.site npm run test:mcp
```

- **Unit tests** (`tests/`): pricing rounding, haversine/travel minutes, diet and allergen normalization, `checkDishSafety`, diet narrowing, parsing natural language and edits, yes/no decisions.
- **MCP smoke** (`scripts/mcp-smoke.ts`): 401 without token, all required tools and schemas, filters and ETA, description sanitization, closed restaurant, allergen/diet/cart-conflict rejections, fake/used/changed confirmation rejections, placement/cancel/reuse, user isolation, ₹2,000 extra confirmation, simulator stages, cancel cutoff, Jain diet narrowing. **All 52 checks pass on the local server, the preview deployment and the production deployment.**

## Local development

Requirements: Node 20+.

```bash
npm install
npm run dev            # Vite on :5173 + Wrangler local Worker on :8787 (D1 auto-created and seeded)
```

- Open http://localhost:5173 (Vite proxies `/api` and `/mcp` to :8787).
- Or build and serve the Worker with static assets: `npm run build && npx wrangler dev --port 8787 --local`.
- D1 schema creation and catalog seeding happen lazily inside the Worker on the first API/MCP request (`ensureReady`), from `src/worker/db.ts` and `data/*.json`. There is no separate migration step.
- `npm run build` outputs the client to `dist/client`.

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `SIM_STEP_SECONDS` | `15` | Seconds per simulator stage: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. |
| `LLM_API_KEY` + `LLM_MODEL` (+ optional `LLM_BASE_URL`) | unset | Enables the optional OpenAI-compatible LLM planner. |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` | unset | Shortcuts that pick a provider, base URL and default model. |
| `LLM_INPUT_COST_PER_M`, `LLM_OUTPUT_COST_PER_M` | `0` | Used by the eval to estimate LLM cost. |

See `.env.example`. In the deployed site, secrets belong in **Sites → Secrets**; the D1 binding `DB` is attached by Sites.

### Deployment

The app runs as one Cloudflare Worker with static assets and D1:

- `src/worker/index.ts` sends `/api/*`, `/mcp` and `/mcp/*` to Hono and serves everything else from the `ASSETS` binding.
- `freebuff-site.json` is the Sites manifest: bundled Worker module `dist/site/index.js` (built with `npx wrangler deploy --dry-run --outdir dist/site`) and `assetsDirectory: "dist/client"` with SPA fallback.
- Sites provides `env.DB` (D1) separately for preview and production. `SIM_STEP_SECONDS` defaults to 15 in code if not set.
- `npm run deploy` is available for a personal Cloudflare account with a real Wrangler D1 id; the demo deployment used the Sites manifest.

## Project layout

```
data/                 dataset JSON (120 restaurants, 3,000 dishes, 40 intents)
evals/results.json    last production eval run (per-intent results + summary)
freebuff-site.json    Sites deploy manifest
scripts/eval.ts       40-intent end-to-end eval harness
scripts/mcp-smoke.ts  real MCP SDK client integration test (52 checks)
src/shared/core.ts    pricing, ETA helpers, normalization, constants
src/worker/           Hono Worker: db, auth, catalog, commerce, tools, mcp, routes, agent/
src/client/           React + Vite Genie app
tests/                Vitest unit tests
screenshots/          UI screenshots from the running app
```

## Good-to-have features

- **G1 Streaming + tool trace**: SSE chat stream; each assistant turn shows expandable tool names, inputs, outputs, ok/fail and duration.
- **G2 Preference memory**: "my usual" rebuilds a cart from past orders and re-validates safety, stock/restaurant open state and budget.
- **G3 Live tracking in chat**: SSE order stream updates a live order card and the Orders panel without reloading.
- **Bonus**: light Hinglish handling. Voice ordering, group orders and weather/time suggestions were **not** built.

## Known limits

- The default deterministic planner covers the dataset intents and common natural variations, not open-ended conversation. The LLM planner is implemented but was not exercised live here (no key available).
- There is no external geocoder: `MG Road, <city>` uses city-centre coordinates, other addresses use a deterministic small offset from the centre.
- Distance uses a straight-line haversine at an average 24 km/h, not road routing.
- Restaurant description sanitization is pattern-based (it removes known injection phrases and imperative instructions); the raw description is kept in `description_raw` only for auditing.
- No payment provider is integrated; orders are cash-on-delivery style placements.

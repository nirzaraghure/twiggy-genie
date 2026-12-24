# 🍽️ Twiggy Genie

**Order food in plain language, from Genie or any MCP-capable assistant, with safety rules enforced in code.**

> "Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian."

🔗 **Live demo:** [twiggy-genie-seven-fawn.vercel.app](https://twiggy-genie-seven-fawn.vercel.app/) · 🎥 **Video:** _add link_ · 📐 [Architecture](ARCHITECTURE.md)

![Twiggy Genie architecture](docs/architecture.svg)

## ✨ Highlights

- **One domain layer** behind REST, MCP and Genie, so no interface can skip a guardrail.
- **Genie uses the real MCP client**, the same tool path as external assistants.
- **Ordering needs a server-issued confirmation ID** that is user-bound, cart-bound, expiring and single-use.
- **Deterministic fallback agent**, so the app runs without an LLM key.
- **Visible agent behaviour:** streaming replies, tool-call trace, live cart and order tracking.

## ⚡ Quick start

Requires **Node.js 22.5+** and npm.

```bash
git clone <your-repo-url>
cd <repo-folder>
npm install
npm run dev
```

| What | URL |
|---|---|
| Web app | http://localhost:3000 |
| Health check | http://localhost:3000/api/health |
| MCP endpoint | http://localhost:3000/mcp |

Production-style run: `npm run build && npm start`

## 🔑 Get a test token

Each request creates a fresh user with the given profile.

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

PowerShell:

```powershell
$body = @{ diet="veg"; allergens=@("peanut"); city="Bengaluru"; budget=500 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/eval/token" -ContentType "application/json" -Body $body
```

`diet` accepts `veg`, `jain`, `eggetarian` or `nonveg`. The response is `{"token": "..."}`. Send it as `Authorization: Bearer <token>` to REST, chat and MCP.

## 🔌 Connect an MCP client

**Cursor** (`mcp.json`):

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**MCP Inspector**:

```bash
npx --yes @modelcontextprotocol/inspector --cli --transport http \
  --server-url "http://localhost:3000/mcp" \
  --header "Authorization: Bearer <token>" --method tools/list
```

## 🧰 MCP tools

| Tool | Purpose |
|---|---|
| `search_restaurants` | Find restaurants using filters |
| `get_menu` | Read a restaurant's menu |
| `add_to_cart` | Add a dish, subject to guardrails |
| `view_cart` | Show the current cart |
| `preview_order` | Price the cart and return a confirmation ID |
| `place_order` | Place the order; requires that ID |
| `track_order` | Get order status |
| `cancel_order` | Cancel before `OUT_FOR_DELIVERY` |

The server also exposes cart-editing and past-order preference tools.

## 🛡️ Safety model

The prompt explains the workflow, but **server code has the final say**.

| Risk | Server-side defence |
|---|---|
| Allergen in a dish | Conflicting dish is rejected |
| Diet violation | Veg, Jain and other diet compatibility checks |
| Ordering without preview | `place_order` requires a valid confirmation ID |
| Cart changed after preview | Confirmation ID is invalidated |
| Replayed or old confirmation | Single-use and time-limited |
| Large order (above ₹2,000) | Second explicit confirmation |
| Closed restaurant | Order is rejected |
| Instructions hidden in restaurant data | Restaurant-authored text is sanitised |

```mermaid
sequenceDiagram
    actor U as User
    participant A as Agent
    participant S as Twiggy server
    U->>A: Order request
    A->>S: add_to_cart (guardrails run)
    A->>S: preview_order
    S-->>A: Cart preview + confirmation ID
    A-->>U: Shall I place it?
    U->>A: Yes
    A->>S: place_order (confirmation ID)
    S-->>A: Order PLACED
```

## 📊 Evaluation

Latest LLM-backed run over the 40 sample intents:

| Metric | Result |
|---|---|
| Task success | **30 / 40 (75%)** |
| Constraint violations | **1** |
| Average tool calls | 3.78 |
| Average latency | 11.78 s |
| Tokens | 924,961 |
| Cost | Not measured (price settings not configured) |

Reports are written to `eval-results/`. The deterministic mode is the reproducible baseline.

```bash
npm run eval                  # evaluation
AGENT_MODE=llm npm run eval   # require the LLM
npm test                      # tests
npm run smoke:mcp             # real MCP SDK check (server must be running)
```

PowerShell: `$env:AGENT_MODE="llm"; npm run eval`

## ⚙️ Configuration

Put these in `.env` (ignored by Git):

```env
AGENT_MODE=auto
LLM_BASE_URL=https://your-endpoint/openai/v1
LLM_API_KEY=your-api-key
LLM_MODEL=your-deployment-name

# Optional for local SQLite; required for persistent Vercel deployments
TURSO_DATABASE_URL=libsql://your-database.turso.io
TURSO_AUTH_TOKEN=your-turso-auth-token
```

| `AGENT_MODE` | Behaviour |
|---|---|
| `auto` | LLM when configured, otherwise deterministic |
| `llm` | Requires the configured LLM |
| `deterministic` | Never calls an LLM |

The LLM endpoint must support the OpenAI Responses API.

## 🗂️ Project structure

```text
api/
└── index.ts    Vercel serverless entry point
src/
├── server.ts   Express entry point
├── api/        Auth, catalogue, cart, order and eval routes
├── core/       Guardrails, domain logic, schemas
├── mcp/        MCP HTTP server and tools
├── agent/      Deterministic and LLM agents, streaming chat
├── web/        Vanilla JS web UI
└── eval/       Evaluator and MCP smoke test
data/           Seeded dataset
eval-results/   Generated reports
vercel.json     Vercel routing and build configuration
```

## 🚀 Deployment

The repository includes a Vercel serverless adapter and `vercel.json`. For persistent state, create a free Turso database and set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in the Vercel project environment. When these variables are present, the app uses the hosted Turso database; local development still uses the SQLite file configured by `DB_FILE`.

Set `GEMINI_API_KEY` and `LLM_MODEL` (or your other LLM provider variables) in Vercel as production secrets. `PUBLIC_BASE_URL` and `MCP_SELF_URL` are derived from `VERCEL_URL` automatically.

`render.yaml` remains available for a persistent Render service with a mounted disk.

## 🔭 Limitations and next steps

Local development uses a SQLite file. The Vercel deployment uses a hosted Turso database for persistent users, tokens, carts, orders and chat sessions. The order simulator advances due statuses when requests or its local timer run; a larger production deployment could move this to a scheduled worker or queue.

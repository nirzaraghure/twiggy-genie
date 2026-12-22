# Twiggy Genie

Twiggy Genie is a complete food-ordering backend, MCP server and web chat agent. It uses one set of server-side guardrails for the REST API, MCP clients and the built-in Genie agent.

## What is included

- Twiggy Commerce REST API for profiles, restaurants, menus, carts and orders
- Remote MCP server at `/mcp` with per-user bearer authentication
- Genie web chat with streaming responses, tool-call trace, live cart and order tracking
- SQLite persistence and seeded 120-restaurants / 3,000-dishes dataset
- Server-enforced diet, allergen, confirmation and closed-restaurant guardrails
- Deterministic fallback agent, plus LLM mode for OpenAI-compatible providers
- 40-intent evaluation and real MCP SDK smoke test

## Requirements

- Node.js 22.5 or newer
- npm

## Run locally

```powershell
cd C:\Users\LPFN3206\Downloads\1797832421911-twiggy_genie_v1
npm install
npm run dev
```

Open:

- Web app: `http://localhost:3000`
- Health: `http://localhost:3000/api/health`
- MCP: `http://localhost:3000/mcp`

For a production-style local run:

```powershell
npm run build
npm start
```

## Configure Microsoft Foundry

Copy `.env.example` to `.env`, then set:

```env
AGENT_MODE=auto
LLM_BASE_URL=https://your-resource.cognitiveservices.azure.com/openai/v1
LLM_API_KEY=your-foundry-key
LLM_MODEL=your-deployment-name
```

The endpoint must expose the OpenAI Responses API. `LLM_MODEL` is your Foundry deployment name. Keep the key in `.env`; `.env` is ignored by Git.

- `AGENT_MODE=auto`: use Foundry when configured, otherwise deterministic
- `AGENT_MODE=llm`: require the configured LLM
- `AGENT_MODE=deterministic`: never call the LLM

Do not put a real key in a committed file or in the README.

## Test token

Create a fresh test user and bearer token:

```powershell
$body = @{
  diet = "veg"
  allergens = @("peanut")
  city = "Bengaluru"
  budget = 500
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/eval/token" -ContentType "application/json" -Body $body
```

The contract accepts all four diet values:

```text
veg | jain | eggetarian | nonveg
```

Every request creates a fresh user and token. The example above can be repeated with `diet = "eggetarian"` or another supported value.

Use the returned `token` as:

```text
Authorization: Bearer <token>
```

The token works for the REST API, web chat and MCP endpoint.

## MCP client setup

Configure your MCP client with:

```text
URL: http://localhost:3000/mcp
Authorization: Bearer <token>
```

The required tools are:

- `search_restaurants`
- `get_menu`
- `add_to_cart`
- `view_cart`
- `preview_order`
- `place_order`
- `track_order`
- `cancel_order`

`place_order` requires a valid, unexpired, single-use confirmation ID returned by `preview_order`.

### MCP Inspector

Create a token, then run Inspector's CLI against the live `/mcp` endpoint:

```powershell
$token = (Invoke-RestMethod -Method Post -Uri "http://localhost:3000/api/eval/token" -ContentType "application/json" -Body (@{ diet="veg"; allergens=@("peanut"); city="Bengaluru"; budget=500 } | ConvertTo-Json)).token
npx --yes @modelcontextprotocol/inspector --cli --transport http --server-url "http://localhost:3000/mcp" --header "Authorization: Bearer $token" --method tools/list
```

## Validation commands

```powershell
npm run build
npm test
npm run eval
npm run smoke:mcp
```

`npm run smoke:mcp` requires the server to be running. It uses the real MCP SDK client and checks authentication, schemas, guardrails and confirmation behavior.

Run the actual Foundry/LLM evaluation with:

```powershell
$env:AGENT_MODE = "llm"
npm run eval
Remove-Item Env:\AGENT_MODE
```

The evaluation report records whether the tested agent was deterministic or LLM-backed, along with task success, constraint violations, tool calls, latency and cost.

Latest actual Foundry-backed run:

- Agent: `llm`
- Task success: `30/40 (75%)`
- Constraint violations: `1`
- Average tool calls: `3.78`
- Average latency: `11.78 seconds`
- Tokens: `924961`
- Reported cost: `$0.0000` because Foundry price overrides were not configured

This result is intentionally documented as-is. The deterministic evaluation remains the reproducible baseline, and the LLM result should be re-run after prompt or model changes.

## Deployment

The included `render.yaml` describes a Render deployment with:

- Node.js build: `npm install && npm run build`
- Start command: `npm start`
- Persistent SQLite disk
- `AGENT_MODE=auto`

Set `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` as secret environment variables in the hosting dashboard. Set `PUBLIC_BASE_URL` to the final public URL.

The project must also be pushed to a public GitHub repository before a hosted deployment can be created.

## Project structure

- `src/server.ts` - Express server entry point
- `src/api/` - authentication, catalog, cart, order and eval REST routes
- `src/core/` - guardrails, catalog, cart, order lifecycle and schemas
- `src/mcp/` - MCP HTTP server and tool registration
- `src/agent/` - deterministic agent, LLM agent and streaming chat
- `src/web/` - dynamic vanilla-JS web UI
- `src/eval/` - 40-intent evaluator and MCP SDK smoke test
- `data/` - seeded dataset
- `eval-results/` - generated evaluation reports

See [ARCHITECTURE.md](ARCHITECTURE.md) for the request flow and security model.

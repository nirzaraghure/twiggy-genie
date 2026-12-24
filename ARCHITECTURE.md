# Twiggy Genie architecture

## High-level design

```text
Browser / MCP client
        |
        | HTTPS + bearer token
        v
Vercel serverless function
  |- api/index.ts adapter
  |- Express REST API
  |- SSE chat
  |- Streamable HTTP MCP
        |
        v
Server-side domain layer
  |- users and tokens
  |- catalog and ETA
  |- cart and confirmations
  |- order lifecycle
  |- guardrails
        |
        v
Turso hosted SQLite

Local development uses the same Express app and domain layer, but connects to a local SQLite file.
```

The web app and external MCP clients use the same domain functions. This prevents a caller from bypassing guardrails by using a different interface.

## Request paths

### Commerce REST

`src/server.ts` creates the Express app and mounts the REST routers. `api/index.ts` is the Vercel serverless entry point and imports that same app. Authentication is bearer-token based. Every cart and order is queried by the authenticated user ID.

### MCP

`src/mcp/http.ts` authenticates the bearer token and creates a per-user MCP server. `src/mcp/tools.ts` registers typed tools that close over that user.

The MCP server exposes the required tools plus cart editing and past-order preference tools.

### Genie chat

`src/agent/chat.ts` persists chat sessions and messages, creates an MCP client using the caller's token, and runs either:

- the deterministic planner, or
- the LLM agent with tool discovery and execution through the real MCP client

SSE events stream assistant text, tool calls, tool results, cart updates and order updates.

## Guardrail model

Guardrails are implemented in `src/core/guardrails.ts` and enforced in domain functions:

- Diet compatibility
- Allergen conflicts
- Jain-friendly checks
- Closed restaurant rejection
- Single-restaurant carts
- High-value confirmation above ₹2,000
- Confirmation ID bound to user, restaurant and cart fingerprint
- Confirmation expiration and single-use enforcement
- Restaurant-authored text sanitisation

The LLM prompt explains the workflow, but server code remains the final authority.

## Confirmation flow

```text
cart -> preview_order -> confirmation_id -> user says yes -> place_order
```

The confirmation ID is:

- tied to the authenticated user
- tied to the restaurant and cart hash
- time-limited
- single-use
- invalidated by cart changes

Orders above ₹2,000 require a second explicit confirmation.

## Order lifecycle

```text
PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
```

The simulator advances order stages. Cancellation is allowed only before `OUT_FOR_DELIVERY`.

## Data and deployment

The database adapter selects persistence from environment variables:

- If `TURSO_DATABASE_URL` is set, `src/db/index.ts` connects to the hosted Turso database through its serverless TypeScript client.
- Otherwise, it opens the local SQLite file configured by `DB_FILE`.

The schema and catalogue dataset are seeded automatically on first open. Hosted Turso persistence keeps users, bearer-token hashes, carts, confirmations, orders, and chat sessions across Vercel serverless instances.

The Vercel deployment is serverless and uses the same application logic as local development. A larger production system could move order simulation to a scheduled worker or queue.

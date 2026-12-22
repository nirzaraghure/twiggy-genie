# Twiggy Genie architecture

## High-level design

```text
Browser / MCP client
        |
        | HTTP + bearer token
        v
Express server
  |- REST API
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
SQLite
```

The web app and external MCP clients use the same domain functions. This prevents a caller from bypassing guardrails by using a different interface.

## Request paths

### Commerce REST

`src/server.ts` mounts the REST routers. Authentication is bearer-token based. Every cart and order is queried by the authenticated user ID.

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

SQLite is the default persistence layer. The dataset is seeded on first database open. For hosted deployment, use a persistent disk for `data/twiggy.db`.

The application is intentionally a single Node process. It is suitable for a demonstration or small deployment. A larger production system would split the database, API and MCP transport, and use a managed database and queue for order simulation.

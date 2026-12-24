# 🍽️ Twiggy Genie

**AI-powered conversational food ordering with dietary and allergen safety enforced at the backend.**

Order food using natural language through the Genie web application or any MCP-compatible AI assistant.

> "Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian."

🔗 **Live Demo:** [Twiggy Genie](https://twiggy-genie-seven-fawn.vercel.app/)  
💻 **Repository:** [GitHub](https://github.com/nirzaraghure/twiggy-genie)  
📐 **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)  

![Twiggy Genie Architecture](docs/architecture.svg)

---

## ✨ Highlights

- **Natural-language food ordering:** Describe what you want instead of navigating complicated forms.
- **One shared domain layer:** REST APIs, MCP tools, and Genie use the same business logic and safety rules.
- **Real MCP integration:** Genie uses an actual MCP client, following the same tool path as external AI assistants.
- **Dietary personalization:** Supports vegetarian, Jain, eggetarian, and non-vegetarian preferences.
- **Allergen-aware ordering:** Enforces restrictions such as peanuts, eggs, and shellfish.
- **Secure order confirmation:** Orders require a server-issued confirmation ID bound to the user and cart.
- **Deterministic fallback agent:** The application can operate without an LLM API key.
- **Transparent agent behavior:** Streaming responses, tool-call traces, live cart updates, and order tracking.
- **Multi-turn conversations:** Users can modify quantities, preferences, and orders through follow-up messages.
- **Persistent production storage:** Turso provides hosted database storage for the Vercel deployment.

---

## 🚀 Live Demo

Try the application:

**https://twiggy-genie-seven-fawn.vercel.app/**

Example prompts:

- `Find something spicy under ₹300.`
- `Show me vegetarian restaurants nearby.`
- `Add two portions of Dabeli to my cart.`
- `Make it less spicy.`
- `Show my latest order status.`

Create an account or log in to explore the ordering experience.

---

## 🏗️ Architecture

Twiggy Genie consists of three main components:

1. **Genie Web Agent:** Understands natural-language requests, manages conversations, and coordinates tool calls.
2. **Commerce API:** Handles authentication, restaurant discovery, menus, carts, order previews, and order management.
3. **MCP Server:** Exposes commerce functionality through the Model Context Protocol using Streamable HTTP.

All interfaces share the same domain layer, ensuring that business rules and safety checks are consistently enforced.

### Order lifecycle

```mermaid
sequenceDiagram
    actor U as User
    participant A as Genie Agent
    participant S as Twiggy Server

    U->>A: Natural-language order request
    A->>S: search_restaurants
    A->>S: get_menu
    A->>S: add_to_cart
    Note over S: Server-side guardrails execute
    A->>S: preview_order
    S-->>A: Cart preview and confirmation ID
    A-->>U: Ask for confirmation
    U->>A: Yes, place it
    A->>S: place_order with confirmation ID
    S-->>A: Order placed
    A-->>U: Order confirmation
```

---

## ⚡ Quick Start

### Prerequisites

- Node.js 22.5 or later
- npm
- Git

### 1. Clone the repository

```bash
git clone https://github.com/nirzaraghure/twiggy-genie.git
cd twiggy-genie
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a local `.env` file.

**Windows PowerShell:**

```powershell
Copy-Item .env.example .env
```

**macOS / Linux:**

```bash
cp .env.example .env
```

Configure the required environment variables in `.env`.

### 4. Start the development server

```bash
npm run dev
```

Open:

http://localhost:3000

### Local endpoints

| Service | URL |
|---|---|
| Web application | `http://localhost:3000` |
| Health check | `http://localhost:3000/api/health` |
| MCP endpoint | `http://localhost:3000/mcp` |

For a production-style local build:

```bash
npm run build
npm start
```

---

## 🔑 Generate a Test Access Token

The evaluation token endpoint creates a fresh test user with the supplied profile.

### cURL

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

### Windows PowerShell

```powershell
$body = @{
    diet = "veg"
    allergens = @("peanut")
    city = "Bengaluru"
    budget = 500
} | ConvertTo-Json

Invoke-RestMethod `
    -Method Post `
    -Uri "http://localhost:3000/api/eval/token" `
    -ContentType "application/json" `
    -Body $body
```

Supported diet values:

- `veg`
- `jain`
- `eggetarian`
- `nonveg`

The response contains a token:

```json
{
  "token": "YOUR_ACCESS_TOKEN"
}
```

Use it in authenticated REST, chat, and MCP requests:

```text
Authorization: Bearer <YOUR_ACCESS_TOKEN>
```

---

## 🔌 Connect an MCP Client

Twiggy Genie exposes a Streamable HTTP MCP endpoint.

### Production endpoint

```text
https://twiggy-genie-seven-fawn.vercel.app/mcp
```

### Local endpoint

```text
http://localhost:3000/mcp
```

### Cursor configuration

Add this to your Cursor `mcp.json`:

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

Replace the token with one generated from the test token endpoint.

To connect to production, replace the local URL with the production MCP endpoint.

### MCP Inspector

You can inspect the MCP server using the official MCP Inspector:

```bash
npx --yes @modelcontextprotocol/inspector --cli \
  --transport http \
  --server-url "http://localhost:3000/mcp" \
  --header "Authorization: Bearer <YOUR_TOKEN>" \
  --method tools/list
```

The local server must be running before executing this command.

---

## 🧰 MCP Tools

Twiggy Genie exposes commerce functionality through MCP tools.

| Tool | Purpose |
|---|---|
| `search_restaurants` | Discover restaurants using filters |
| `get_menu` | Retrieve a restaurant's menu |
| `add_to_cart` | Add dishes to the cart with safety checks |
| `view_cart` | View the current cart |
| `preview_order` | Calculate the order and generate a confirmation ID |
| `place_order` | Place an order using a valid confirmation ID |
| `track_order` | Retrieve order status |
| `cancel_order` | Cancel an eligible order |

Additional tools support cart modifications and past-order preferences.

---

## 🛡️ Safety Model

**The AI suggests. The backend decides.**

Safety rules are enforced in server-side business logic rather than relying only on prompts or model behavior.

| Risk | Server-side protection |
|---|---|
| Allergen conflicts | Rejects dishes containing restricted allergens |
| Dietary violations | Checks compatibility with user dietary preferences |
| Ordering without preview | Requires a valid confirmation ID |
| Cart modified after preview | Invalidates the previous confirmation |
| Replayed confirmation | Confirmation IDs are single-use |
| Expired confirmation | Confirmation IDs are time-limited |
| High-value orders | Orders above ₹2,000 require a second confirmation |
| Closed restaurants | Prevents orders from closed restaurants |
| Malicious restaurant instructions | Sanitizes restaurant-authored content |

### Order confirmation security

The order confirmation ID is:

- Issued by the server.
- Bound to the authenticated user.
- Bound to the cart state.
- Time-limited.
- Single-use.

This prevents an order from being placed using an expired, replayed, or outdated confirmation.

---

## 📊 Evaluation Results

Latest recorded LLM-backed evaluation across 40 sample ordering intents:

| Metric | Result |
|---|---:|
| Task success | **30 / 40 (75%)** |
| Constraint violations | **1** |
| Average tool calls | 3.78 |
| Average latency | 11.78 seconds |
| Tokens used | 924,961 |
| Cost | Not measured |

Evaluation reports are generated in the `eval-results/` directory.

The deterministic agent provides a reproducible baseline, while LLM-backed evaluation tests natural-language agent behavior.

### Run evaluations and tests

```bash
npm test
npm run eval
npm run smoke:mcp
```

To require the LLM during evaluation:

**macOS / Linux:**

```bash
AGENT_MODE=llm npm run eval
```

**Windows PowerShell:**

```powershell
$env:AGENT_MODE = "llm"
npm run eval
```

The application must be running before executing the MCP smoke test.

---

## ⚙️ Configuration

Twiggy Genie uses environment variables for agent behavior, LLM providers, database connections, and deployment configuration.

Create a `.env` file locally. On Vercel, configure production variables through Project Settings → Environment Variables.

### Example configuration

```env
# Agent configuration
AGENT_MODE=auto

# LLM provider configuration
GEMINI_API_KEY=your-gemini-api-key
LLM_MODEL=your-supported-model-name

# Optional custom OpenAI-compatible provider
LLM_BASE_URL=https://your-endpoint/v1
LLM_API_KEY=your-api-key

# Hosted Turso database
TURSO_DATABASE_URL=libsql://your-database.turso.io
TURSO_AUTH_TOKEN=your-turso-auth-token
```

Use the variables required by your selected provider. Do not commit actual secrets to Git.

### Agent modes

| Mode | Behavior |
|---|---|
| `auto` | Uses an LLM when configured; otherwise falls back to deterministic mode |
| `llm` | Requires a configured LLM |
| `deterministic` | Uses the rule-based agent without calling an LLM |

`LLM_MODEL` overrides the provider's default model.

---

## 🗄️ Database and Deployment

### Local development

The application uses a local SQLite database.

The database file can be configured using `DB_FILE`.

### Production deployment

The Vercel deployment uses Turso for persistent database storage.

Configure these environment variables in Vercel:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `GEMINI_API_KEY` (when using Gemini)
- `LLM_MODEL`

The Vercel serverless adapter is configured through `api/index.ts` and `vercel.json`.

`PUBLIC_BASE_URL` and `MCP_SELF_URL` can be derived from `VERCEL_URL` by the Vercel entry point.

### Render deployment

The repository also includes `render.yaml` for deploying the application as a persistent Render service with a mounted disk.

---

## 🗂️ Project Structure

```text
twiggy-genie/
│
├── api/
│   └── index.ts          # Vercel serverless entry point
│
├── src/
│   ├── server.ts         # Express application entry point
│   ├── api/              # Authentication, catalogue, cart and order APIs
│   ├── core/             # Domain logic, schemas and guardrails
│   ├── db/               # Database access and persistence
│   ├── mcp/              # MCP HTTP server and tools
│   ├── agent/            # Deterministic and LLM agents
│   ├── web/              # Web application interface
│   └── eval/             # Evaluation and MCP smoke tests
│
├── data/                 # Seeded dataset
├── docs/                 # Architecture assets and documentation
├── eval-results/         # Generated evaluation reports
│
├── ARCHITECTURE.md       # Architecture documentation
├── render.yaml           # Render deployment configuration
├── vercel.json           # Vercel routing and build configuration
├── package.json
└── README.md
```

---

## 🔭 Limitations and Future Improvements

- Restaurant availability, delivery estimates, and order progression are simulated.
- The order simulator advances due statuses when requests arrive or its local timer runs.
- A scheduled worker or queue could provide more reliable background order updates at scale.
- Evaluation currently covers a limited set of 40 sample intents.
- Further improvements to evaluation accuracy and failure handling are planned.

---

## 🤖 AI-Assisted Development

AI tools were used as development assistants throughout the project.

| Tool | Usage |
|---|---|
| OpenCode | Project implementation and development |
| GitHub Copilot | Coding assistance |
| Claude | Architecture planning, documentation, and design assistance |

AI-generated suggestions were reviewed and tested as part of the development workflow.

---

## 👩‍💻 Author

**Nirzara ghure**

Twiggy Genie was built to explore conversational commerce, AI agents, Model Context Protocol integrations, and backend-enforced food safety.

🔗 **GitHub:** [nirzaraghure](https://github.com/nirzaraghure)

🌐 **Live Project:** [Twiggy Genie](https://twiggy-genie-seven-fawn.vercel.app/)

---

⭐ If you find Twiggy Genie interesting, consider giving the repository a star!

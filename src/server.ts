/**
 * Twiggy Genie server entry point.
 *
 * One Express app serves:
 *   - /api/eval/token         fresh eval user + bearer token
 *   - /api/auth, /api/me      accounts and profile (diet, allergens, city, budget, address)
 *   - /api/restaurants etc.   Twiggy Commerce REST API (catalog, cart, orders, track)
 *   - /api/chat               Genie agent chat (SSE streaming + session persistence)
 *   - /mcp                    remote MCP server (Streamable HTTP, per-user bearer auth)
 *   - /                       Genie web app (static files from src/web)
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import { openDatabase } from './db/index.js';
import { createAuthRouter, createMeRouter } from './api/auth.routes.js';
import { createCatalogRouter } from './api/catalog.routes.js';
import { createCartRouter } from './api/cart.routes.js';
import { createOrdersRouter, createTrackRouter } from './api/orders.routes.js';
import { createEvalRouter } from './api/eval.routes.js';
import { createChatRouter } from './agent/chat.js';
import { createMcpRouter } from './mcp/http.js';
import { startSimulator, stopSimulator } from './core/orders.js';

export async function createApp(): Promise<express.Express> {
  await openDatabase();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // --- CORS (the Genie UI and external MCP clients may be hosted elsewhere) ---
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, baggage, sentry-trace',
    );
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // --- Health ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'twiggy-genie',
      status: 'ok',
      agent: config.effectiveAgent,
      agent_mode: config.agentMode,
      llm_configured: Boolean(config.llm),
      simulator_enabled: config.simulatorEnabled,
      time: new Date().toISOString(),
    });
  });

  // --- API routers ---
  app.use('/api/eval', createEvalRouter());
  app.use('/api/auth', createAuthRouter());
  app.use('/api/me', createMeRouter());
  app.use('/api/chat', createChatRouter());
  app.use('/api', createCatalogRouter());
  app.use('/api/cart', createCartRouter());
  app.use('/api/orders', createOrdersRouter());
  app.use('/api/track', createTrackRouter());

  // --- Remote MCP server (Streamable HTTP) ---
  app.use('/mcp', createMcpRouter());

  // --- Genie web app (static, no build step) ---
  const webDir = path.join(config.rootDir, 'src', 'web');
  app.use(express.static(webDir, { index: 'index.html', extensions: ['html'] }));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(webDir, 'index.html'));
  });

  // --- 404 for unknown API / MCP routes ---
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/mcp' || req.path.startsWith('/mcp/') || req.path.startsWith('/api/')) {
      res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
      return;
    }
    next();
  });

  // --- JSON / error handling ---
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    const e = err as { type?: string; status?: number; message?: string } | undefined;
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
      return;
    }
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } });
      return;
    }
    console.error('[twiggy] unhandled error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: e?.message ?? 'Internal server error' } });
  });

  return app;
}

export interface RunningServer {
  server: import('node:http').Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startServer(opts: { port?: number; host?: string; simulator?: boolean } = {}): Promise<RunningServer> {
  const app = await createApp();
  const useSimulator = opts.simulator ?? config.simulatorEnabled;
  if (useSimulator) startSimulator(1000);
  const port = opts.port ?? config.port;
  const host = opts.host ?? config.host;
  const server = await new Promise<import('node:http').Server>((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on('error', reject);
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  // Keep the agent's self-MCP URL pointed at the port we actually bound (important when port=0).
  if (!process.env.MCP_SELF_URL) config.mcpSelfUrl = `http://127.0.0.1:${actualPort}/mcp`;
  const close = async (): Promise<void> => {
    if (useSimulator) stopSimulator();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Do not let idle keep-alive / SSE sockets keep the process alive during shutdown.
      try {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        /* ignore */
      }
    });
  };
  return { server, port: actualPort, url: `http://localhost:${actualPort}`, close };
}

const isMain = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url : false;

if (isMain) {
  startServer()
    .then(({ url }) => {
      console.log(`Twiggy Genie is running at ${url}`);
      console.log(`  Genie chat UI : ${url}/`);
      console.log(`  MCP endpoint  : ${config.publicBaseUrl}/mcp  (Authorization: Bearer <token>)`);
      console.log(`  Agent mode    : ${config.effectiveAgent}${config.llm ? ` (${config.llm.provider} / ${config.llm.model})` : ' (no LLM configured — keyless deterministic Genie)'}`);
      console.log(`  Simulator     : ${config.simulatorEnabled ? `on (stage seconds: ${config.simulatorStageSeconds.join(', ')})` : 'off'}`);
    })
    .catch((err) => {
      console.error('Failed to start Twiggy Genie:', err);
      process.exit(1);
    });
  const shutdown = (): void => {
    try {
      stopSimulator();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

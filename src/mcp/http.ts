import { Router, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServerForUser } from './server.js';
import { getUserByToken } from '../core/users.js';
import { extractBearer } from '../api/helpers.js';

/**
 * Remote MCP endpoint (Streamable HTTP, stateless) at POST /mcp.
 *
 * Auth: `Authorization: Bearer <token>` where token is a session token (signup/login) or an eval token
 * (POST /api/eval/token). Each HTTP request gets a fresh MCP server bound to that user, so tools can
 * only ever read/modify the authenticated user's cart and orders.
 */
export function createMcpRouter(): Router {
  const router = Router();

  router.post('/', async (req: Request, res: Response) => {
    const token = extractBearer(req);
    const user = await getUserByToken(token);
    if (!user) {
      res
        .status(401)
        .set('WWW-Authenticate', 'Bearer realm="twiggy-mcp"')
        .json({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message:
              'Unauthorized. Send "Authorization: Bearer <token>". Get a token from POST /api/eval/token (eval profile) or POST /api/auth/login (Genie account).',
          },
          id: (req.body as { id?: unknown } | undefined)?.id ?? null,
        });
      return;
    }

    const server = createMcpServerForUser(user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: no session id, every request is self-contained
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] request failed:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal MCP server error' },
          id: (req.body as { id?: unknown } | undefined)?.id ?? null,
        });
      }
    }
  });

  // Stateless server: no standalone SSE stream and no sessions to delete.
  const methodNotAllowed = (req: Request, res: Response): void => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: `Method ${req.method} not allowed. This stateless MCP endpoint accepts JSON-RPC messages via POST /mcp with an Authorization: Bearer <token> header.`,
        },
        id: null,
      });
  };
  router.get('/', methodNotAllowed);
  router.delete('/', methodNotAllowed);

  return router;
}

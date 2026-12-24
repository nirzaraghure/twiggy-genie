/**
 * Genie chat service + REST/SSE routes.
 *
 * - Persists chat sessions and messages (SQLite: chat_sessions / chat_messages).
 * - Runs one agent turn per user message: connects a real MCP client with the caller's bearer
 *   token, runs the configured agent (LLM with deterministic fallback, or deterministic only),
 *   emits streaming events, and persists the new session state (pending confirmation, LLM gate).
 * - POST /api/chat/messages streams SSE events (or returns JSON with stream:false); the stream
 *   stays open after `done` so live order status updates (order_update) are pushed into the chat.
 */
import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { config } from '../config.js';
import { orderBus } from '../core/bus.js';
import { getOrderForUser } from '../core/orders.js';
import { dbAll, dbGet, dbRun } from '../db/index.js';
import {
  ChatMessageBodySchema,
  type Cart,
  type Order,
} from '../core/schemas.js';
import { runDeterministicAgent } from './deterministic.js';
import { computeCostUsd, runLlmAgent } from './llm.js';
import { TwiggyMcpClient } from './mcp-client.js';
import {
  NULL_EMITTER,
  type AgentContext,
  type AgentRunResult,
  type AgentUsage,
  type ChatEmitter,
  type Pending,
  type SessionState,
  type ToolTraceEntry,
} from './types.js';
import { currentUser, requireAuth } from '../api/helpers.js';
import type { User } from '../core/schemas.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChatSessionRow {
  id: string;
  user_id: string;
  title: string;
  state: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  meta: string;
  created_at: string;
}

export interface ChatSessionView {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

export interface ChatMessageView {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at: string;
  meta: Record<string, unknown>;
}

export interface TurnResult {
  session_id: string;
  user_message_id: string;
  message_id: string;
  reply: string;
  agent: 'llm' | 'deterministic';
  fallback: boolean;
  fallbackReason?: string;
  tool_calls: ToolTraceEntry[];
  cart: Cart | null;
  order: Order | null;
  pending: Pending | null;
  suggestions: string[];
  usage: AgentUsage;
  cost_usd: number;
  latency_ms: number;
  model?: string;
}

export interface RunChatTurnOptions {
  user: User;
  token: string;
  sessionId?: string;
  message: string;
  emit?: ChatEmitter;
  /** Override the MCP endpoint (tests). Defaults to this server's /mcp. */
  mcpUrl?: string;
  /** Called as soon as the session + user message exist, before the agent runs. */
  onStart?: (info: { sessionId: string; userMessageId: string }) => void;
}

export class ChatError extends Error {
  constructor(
    public readonly code: 'SESSION_NOT_FOUND' | 'BAD_REQUEST' | 'AGENT_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'ChatError';
  }
}

const ZERO_USAGE: AgentUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Session / message persistence
// ---------------------------------------------------------------------------

function toSessionView(row: ChatSessionRow, messageCount?: number): ChatSessionView {
  return {
    id: row.id,
    title: row.title,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(messageCount != null ? { message_count: messageCount } : {}),
  };
}

function toMessageView(row: ChatMessageRow): ChatMessageView {
  return {
    id: row.id,
    role: (row.role === 'assistant' || row.role === 'system' ? row.role : 'user') as ChatMessageView['role'],
    content: row.content,
    created_at: row.created_at,
    meta: parseJson<Record<string, unknown>>(row.meta, {}),
  };
}

function titleFromMessage(message: string): string {
  const t = message.replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 48 ? `${t.slice(0, 46).trimEnd()}…` : t;
}

export async function listSessions(userId: string): Promise<ChatSessionView[]> {
  const rows = await dbAll<ChatSessionRow & { message_count: number }>(
    `SELECT s.*, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count
       FROM chat_sessions s WHERE s.user_id = ? ORDER BY s.updated_at DESC, s.rowid DESC`,
    userId,
  );
  return rows.map((r) => toSessionView(r, Number(r.message_count ?? 0)));
}

export async function getSessionRow(userId: string, sessionId: string): Promise<ChatSessionRow | undefined> {
  return dbGet<ChatSessionRow>('SELECT * FROM chat_sessions WHERE id = ? AND user_id = ?', sessionId, userId);
}

export async function createSession(userId: string, title?: string): Promise<ChatSessionView> {
  const id = genId('chat');
  const now = new Date().toISOString();
  const t = (title ?? '').trim().slice(0, 80) || 'New chat';
  await dbRun('INSERT INTO chat_sessions (id, user_id, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, userId, t, '{}', now, now);
  return { id, title: t, created_at: now, updated_at: now, message_count: 0 };
}

export async function renameSession(userId: string, sessionId: string, title: string): Promise<ChatSessionView | null> {
  const existing = await getSessionRow(userId, sessionId);
  if (!existing) return null;
  const t = title.trim().slice(0, 80) || existing.title;
  const now = new Date().toISOString();
  await dbRun('UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?', t, now, sessionId, userId);
  return toSessionView({ ...existing, title: t, updated_at: now });
}

export async function deleteSession(userId: string, sessionId: string): Promise<boolean> {
  const existing = await getSessionRow(userId, sessionId);
  if (!existing) return false;
  await dbRun('DELETE FROM chat_messages WHERE session_id = ?', sessionId);
  await dbRun('DELETE FROM chat_sessions WHERE id = ? AND user_id = ?', sessionId, userId);
  return true;
}

export async function getMessages(sessionId: string): Promise<ChatMessageView[]> {
  const rows = await dbAll<ChatMessageRow>('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC', sessionId);
  return rows.map(toMessageView);
}

export async function getSessionWithMessages(userId: string, sessionId: string): Promise<{ session: ChatSessionView; messages: ChatMessageView[]; state: SessionState } | null> {
  const row = await getSessionRow(userId, sessionId);
  if (!row) return null;
  const messages = await getMessages(sessionId);
  return {
    session: toSessionView(row, messages.length),
    messages,
    state: parseJson<SessionState>(row.state, {}),
  };
}

async function getLatestOrderForUser(userId: string): Promise<Order | null> {
  const row = await dbGet<{ id: string }>('SELECT id FROM orders WHERE user_id = ? ORDER BY placed_at DESC, rowid DESC LIMIT 1', userId);
  if (!row) return null;
  try {
    return await getOrderForUser({ id: userId } as User, row.id);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// One chat turn
// ---------------------------------------------------------------------------

export async function runChatTurn(opts: RunChatTurnOptions): Promise<TurnResult> {
  const { user, token, message } = opts;
  const emit = opts.emit ?? NULL_EMITTER;

  // Resolve or create the session.
  let session: ChatSessionRow;
  if (opts.sessionId) {
    const found = await getSessionRow(user.id, opts.sessionId);
    if (!found) throw new ChatError('SESSION_NOT_FOUND', `Chat session "${opts.sessionId}" was not found.`);
    session = found;
  } else {
    const created = await createSession(user.id, titleFromMessage(message));
    session = (await getSessionRow(user.id, created.id))!;
  }

  const priorRows = await dbAll<ChatMessageRow>('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC', session.id);
  const now = new Date().toISOString();
  const userMessageId = genId('msg');
  await dbRun('INSERT INTO chat_messages (id, session_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)', userMessageId, session.id, 'user', message, '{}', now);
  opts.onStart?.({ sessionId: session.id, userMessageId });

  // History for the agent always ends with the current user message.
  const prior = priorRows
    .filter((r) => r.role === 'user' || r.role === 'assistant')
    .slice(-24)
    .map((r) => ({ role: r.role as 'user' | 'assistant', content: r.content }));
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [...prior, { role: 'user', content: message }];
  const turnIndex = priorRows.filter((r) => r.role === 'user').length;

  let state = parseJson<SessionState>(session.state, {});
  if (!state || typeof state !== 'object') state = {};

  const useLlm = config.effectiveAgent === 'llm' && Boolean(config.llm);
  const started = Date.now();
  let result: AgentRunResult;
  let agent: 'llm' | 'deterministic' = 'deterministic';
  let fallback = false;
  let fallbackReason: string | undefined;
  let costUsd = 0;

  let mcp: TwiggyMcpClient | null = null;
  try {
    mcp = await TwiggyMcpClient.connect(token, { url: opts.mcpUrl, listTools: useLlm });
    const ctx: AgentContext = { user, mcp, history, state, emit, turnIndex };
    if (useLlm) {
      result = await runLlmAgent(ctx);
      fallback = Boolean(result.fallback);
      fallbackReason = result.fallbackReason;
      agent = fallback ? 'deterministic' : 'llm';
      if (!fallback && config.llm) {
        const u = result.usage ?? ZERO_USAGE;
        costUsd = computeCostUsd(u.input_tokens, u.output_tokens, config.llm);
      }
    } else {
      result = await runDeterministicAgent(ctx);
      agent = 'deterministic';
    }
  } finally {
    if (mcp) {
      try {
        await mcp.close();
      } catch {
        /* ignore */
      }
    }
  }

  const latencyMs = Date.now() - started;
  const usage: AgentUsage = result.usage ?? ZERO_USAGE;
  const assistantId = genId('msg');
  const meta: Record<string, unknown> = {
    tool_calls: result.toolCalls,
    suggestions: result.suggestions,
    agent,
    fallback,
    ...(fallbackReason ? { fallbackReason } : {}),
    usage,
    cost_usd: costUsd,
    latency_ms: latencyMs,
    ...(config.llm?.model && agent === 'llm' ? { model: config.llm.model } : {}),
  };
  await dbRun(
    'INSERT INTO chat_messages (id, session_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    assistantId,
    session.id,
    'assistant',
    result.reply,
    JSON.stringify(meta),
    new Date().toISOString(),
  );

  const newState: SessionState = {
    pending: result.pending ?? null,
    llmGate: useLlm ? (state.llmGate ?? null) : null,
  };
  await dbRun('UPDATE chat_sessions SET state = ?, updated_at = ? WHERE id = ?', JSON.stringify(newState), new Date().toISOString(), session.id);

  return {
    session_id: session.id,
    user_message_id: userMessageId,
    message_id: assistantId,
    reply: result.reply,
    agent,
    fallback,
    ...(fallbackReason ? { fallbackReason } : {}),
    tool_calls: result.toolCalls,
    cart: result.cart ?? null,
    order: result.order ?? null,
    pending: result.pending ?? null,
    suggestions: result.suggestions ?? [],
    usage,
    cost_usd: costUsd,
    latency_ms: latencyMs,
    ...(agent === 'llm' && config.llm?.model ? { model: config.llm.model } : {}),
  };
}

// ---------------------------------------------------------------------------
// HTTP router: /api/chat
// ---------------------------------------------------------------------------

const SSE_HEARTBEAT_MS = 15000;
const SSE_MAX_LIFETIME_MS = 30 * 60 * 1000;

export function createChatRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/meta', (_req, res) => {
    const user = currentUser(res);
    res.json({
      ok: true,
      agent: config.effectiveAgent,
      agent_mode: config.agentMode,
      llm_configured: Boolean(config.llm),
      provider: config.llm?.provider ?? null,
      model: config.effectiveAgent === 'llm' ? (config.llm?.model ?? null) : null,
      user: {
        id: user.id,
        name: user.name,
        city: user.city,
        address: user.address,
        diet: user.diet,
        allergens: user.allergens,
        budget: (user as unknown as { budget?: number }).budget ?? null,
      },
    });
  });

  router.get('/sessions', async (_req, res) => {
    const user = currentUser(res);
    res.json({ ok: true, sessions: await listSessions(user.id) });
  });

  router.post('/sessions', async (req, res) => {
    const user = currentUser(res);
    const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
    const session = await createSession(user.id, title);
    res.status(201).json({ ok: true, session });
  });

  router.get('/sessions/:id', async (req, res) => {
    const user = currentUser(res);
    const data = await getSessionWithMessages(user.id, String(req.params.id));
    if (!data) {
      res.status(404).json({ ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'Chat session not found.' } });
      return;
    }
    // Attach the latest order + a fresh cart snapshot when cheaply available, so the UI can restore the panels.
    let latestOrder: Order | null = null;
    try {
      latestOrder = await getLatestOrderForUser(user.id);
    } catch {
      latestOrder = null;
    }
    res.json({ ok: true, ...data, latest_order: latestOrder });
  });

  router.patch('/sessions/:id', async (req, res) => {
    const user = currentUser(res);
    const title = typeof req.body?.title === 'string' ? req.body.title : '';
    if (!title.trim()) {
      res.status(400).json({ ok: false, error: { code: 'BAD_REQUEST', message: 'A non-empty "title" is required.' } });
      return;
    }
    const session = await renameSession(user.id, String(req.params.id), title);
    if (!session) {
      res.status(404).json({ ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'Chat session not found.' } });
      return;
    }
    res.json({ ok: true, session });
  });

  router.delete('/sessions/:id', async (req, res) => {
    const user = currentUser(res);
    const ok = await deleteSession(user.id, String(req.params.id));
    if (!ok) {
      res.status(404).json({ ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'Chat session not found.' } });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/messages', async (req: Request, res: Response) => {
    const user = currentUser(res);
    const token = String(res.locals.token ?? '');
    const parsed = ChatMessageBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Body must be { "message": string, "session_id"?: string, "stream"?: boolean }.' },
        issues: parsed.error.issues,
      });
      return;
    }
    const { message, session_id, stream } = parsed.data;

    if (session_id && !(await getSessionRow(user.id, session_id))) {
      res.status(404).json({ ok: false, error: { code: 'SESSION_NOT_FOUND', message: `Chat session "${session_id}" was not found.` } });
      return;
    }

    // ---- Non-streaming JSON mode (used by the eval harness and simple clients) ----
    if (stream === false) {
      try {
        const result = await runChatTurn({ user, token, sessionId: session_id, message });
        res.json({ ok: true, ...result });
      } catch (err) {
        sendChatError(res, err);
      }
      return;
    }

    // ---- Streaming SSE mode ----
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    let closed = false;
    const send = (event: string, data: unknown): void => {
      if (closed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* client went away */
      }
    };

    const unsubscribe = orderBus.subscribe((evt) => {
      if (evt.userId !== user.id) return;
      send('order_update', evt.order);
    });
    const heartbeat = setInterval(() => {
      if (!closed) {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }
    }, SSE_HEARTBEAT_MS);
    const maxLifetime = setTimeout(() => cleanup(), SSE_MAX_LIFETIME_MS);
    heartbeat.unref?.();
    maxLifetime.unref?.();

    function cleanup(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(maxLifetime);
      unsubscribe();
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    res.on('close', cleanup);
    req.on('aborted', cleanup);

    const emit: ChatEmitter = {
      token: (text) => send('token', { text }),
      toolCall: (entry) => send('tool_call', entry),
      toolResult: (entry) => send('tool_result', entry),
      cart: (cart) => send('cart', cart),
      order: (order) => send('order', order),
    };

    try {
      const result = await runChatTurn({
        user,
        token,
        sessionId: session_id,
        message,
        emit,
        onStart: (info) => send('start', { session_id: info.sessionId, user_message_id: info.userMessageId }),
      });
      send('done', result);
      // Keep the stream open after `done` so order_update events keep flowing into the chat.
    } catch (err) {
      const code = err instanceof ChatError ? err.code : 'AGENT_ERROR';
      const msg = err instanceof Error ? err.message : String(err);
      send('error', { code, message: msg });
      cleanup();
    }
  });

  return router;
}

function sendChatError(res: Response, err: unknown): void {
  if (err instanceof ChatError) {
    const status = err.code === 'SESSION_NOT_FOUND' ? 404 : 400;
    res.status(status).json({ ok: false, error: { code: err.code, message: err.message } });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  res.status(500).json({ ok: false, error: { code: 'AGENT_ERROR', message } });
}

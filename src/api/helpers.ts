import type { NextFunction, Request, Response } from 'express';
import { getUserByToken } from '../core/users.js';
import type { User } from '../core/schemas.js';

/** Extract a bearer token from the Authorization header. */
export function extractBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

/** Express middleware: resolves the bearer token to a user and stores it in res.locals. */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearer(req);
  const user = await getUserByToken(token);
  if (!user) {
    res.status(401).json({
      ok: false,
      error: {
        code: 'UNAUTHORIZED',
        message:
          'Missing or invalid bearer token. Create one with POST /api/eval/token, or sign up / log in via /api/auth/signup and /api/auth/login.',
      },
    });
    return;
  }
  res.locals.user = user;
  res.locals.token = token;
  next();
}

export function currentUser(res: Response): User {
  return res.locals.user as User;
}

/** HTTP status for a failed commerce operation. */
export function httpStatusForCode(code: string | undefined): number {
  if (!code) return 400;
  if (code.endsWith('NOT_FOUND')) return 404;
  if (code === 'CART_EMPTY') return 400;
  return 409;
}

/** Send an operation result as a REST response (200 on ok, 4xx with the same payload on failure). */
export function sendResult(res: Response, result: { ok: boolean; code?: string; message?: string } & Record<string, unknown>, okStatus = 200): void {
  if (result.ok) {
    res.status(okStatus).json(result);
    return;
  }
  res.status(httpStatusForCode(result.code)).json({ ...result, error: { code: result.code ?? 'ERROR', message: result.message ?? 'Request failed' } });
}

/** Small helper to read a string query parameter. */
export function qStr(req: Request, name: string): string | undefined {
  const v = req.query[name];
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  return undefined;
}

export function qNum(req: Request, name: string): number | undefined {
  const v = qStr(req, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function qBool(req: Request, name: string): boolean | undefined {
  const v = qStr(req, name);
  if (v === undefined) return undefined;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

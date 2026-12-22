import { Router } from 'express';
import {
  LoginBodySchema,
  SignupBodySchema,
  UpdateProfileBodySchema,
} from '../core/schemas.js';
import {
  UserError,
  authenticate,
  createUser,
  issueToken,
  revokeToken,
  updateProfile,
} from '../core/users.js';
import { config } from '../config.js';
import { currentUser, extractBearer, requireAuth } from './helpers.js';

export function createAuthRouter(): Router {
  const router = Router();

  router.post('/signup', (req, res) => {
    const parsed = SignupBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid signup payload', details: parsed.error.issues } });
      return;
    }
    try {
      const user = createUser(parsed.data);
      const token = issueToken(user.id, 'session', config.sessionTtlDays);
      res.status(201).json({ ok: true, token, user });
    } catch (err) {
      if (err instanceof UserError) {
        res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
  });

  router.post('/login', (req, res) => {
    const parsed = LoginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Email and password are required.' } });
      return;
    }
    const user = authenticate(parsed.data.email, parsed.data.password);
    if (!user) {
      res.status(401).json({ ok: false, error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect email or password.' } });
      return;
    }
    const token = issueToken(user.id, 'session', config.sessionTtlDays);
    res.json({ ok: true, token, user });
  });

  router.post('/logout', requireAuth, (req, res) => {
    const token = extractBearer(req);
    if (token) revokeToken(token);
    res.json({ ok: true });
  });

  return router;
}

export function createMeRouter(): Router {
  const router = Router();

  router.get('/', requireAuth, (_req, res) => {
    res.json({ ok: true, user: currentUser(res) });
  });

  router.patch('/', requireAuth, (req, res) => {
    const parsed = UpdateProfileBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid profile update', details: parsed.error.issues } });
      return;
    }
    try {
      const { user, removed } = updateProfile(currentUser(res), parsed.data);
      res.json({ ok: true, user, cart_removed: removed });
    } catch (err) {
      if (err instanceof UserError) {
        res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
  });

  return router;
}

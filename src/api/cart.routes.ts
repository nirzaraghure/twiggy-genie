import { Router } from 'express';
import { AddCartItemBodySchema, UpdateCartItemBodySchema } from '../core/schemas.js';
import { addToCart, clearCart, updateCartItem, viewCart } from '../core/cart.js';
import { currentUser, requireAuth, sendResult } from './helpers.js';

/** Twiggy Commerce API: cart. Every cart belongs to exactly one authenticated user. */
export function createCartRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (_req, res) => {
    sendResult(res, await viewCart(currentUser(res)));
  });

  router.post('/items', async (req, res) => {
    const parsed = AddCartItemBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'dish_id is required and quantity must be 1..50', details: parsed.error.issues } });
      return;
    }
    sendResult(res, await addToCart(currentUser(res), parsed.data));
  });

  router.patch('/items/:dishId', async (req, res) => {
    const parsed = UpdateCartItemBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'quantity must be 0..50 (0 removes the line)' } });
      return;
    }
    sendResult(res, await updateCartItem(currentUser(res), String(req.params.dishId), parsed.data.quantity));
  });

  router.delete('/items/:dishId', async (req, res) => {
    sendResult(res, await updateCartItem(currentUser(res), String(req.params.dishId), 0));
  });

  router.delete('/', async (_req, res) => {
    sendResult(res, await clearCart(currentUser(res)));
  });

  return router;
}

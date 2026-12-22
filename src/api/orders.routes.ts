import { Router } from 'express';
import { CancelOrderBodySchema, PlaceOrderBodySchema } from '../core/schemas.js';
import { orderBus } from '../core/bus.js';
import {
  cancelOrder,
  forceAdvanceOrder,
  getOrderForUser,
  listOrders,
  placeOrder,
  previewOrder,
  trackOrder,
  updateOrderWithCart,
} from '../core/orders.js';
import { currentUser, requireAuth, sendResult } from './helpers.js';

/** Twiggy Commerce API: order preview, placement, tracking, cancellation + simulator controls. */
export function createOrdersRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  // GET /api/orders — newest first
  router.get('/', (_req, res) => {
    const user = currentUser(res);
    res.json({ ok: true, orders: listOrders(user) });
  });

  // POST /api/orders/preview — returns { confirmation_id, expires_at, preview }
  router.post('/preview', (_req, res) => {
    sendResult(res, previewOrder(currentUser(res)));
  });

  // POST /api/orders — { confirmation_id, confirm_over_budget? }
  router.post('/', (req, res) => {
    const parsed = PlaceOrderBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        ok: false,
        code: 'CONFIRMATION_INVALID',
        error: { code: 'CONFIRMATION_INVALID', message: 'A confirmation_id from POST /api/orders/preview is required to place an order.' },
        message: 'A confirmation_id from POST /api/orders/preview is required to place an order.',
      });
      return;
    }
    sendResult(res, placeOrder(currentUser(res), parsed.data), 201);
  });

  // GET /api/orders/:id
  router.get('/:id', (req, res) => {
    const user = currentUser(res);
    const id = String(req.params.id);
    const order = getOrderForUser(user, id);
    if (!order) {
      res.status(404).json({ ok: false, error: { code: 'ORDER_NOT_FOUND', message: `No order "${id}" for this user.` } });
      return;
    }
    res.json({ ok: true, order });
  });

  // POST /api/orders/:id/cancel
  router.post('/:id/cancel', (req, res) => {
    const parsed = CancelOrderBodySchema.safeParse(req.body ?? {});
    sendResult(res, cancelOrder(currentUser(res), { order_id: String(req.params.id), reason: parsed.success ? parsed.data.reason : undefined }));
  });

  // POST /api/orders/:id/add-cart — merge the current cart into an active order
  router.post('/:id/add-cart', (req, res) => {
    sendResult(res, updateOrderWithCart(currentUser(res), String(req.params.id)));
  });

  // POST /api/orders/:id/advance — force the simulator to advance one stage (demo/tests)
  router.post('/:id/advance', (req, res) => {
    const user = currentUser(res);
    const id = String(req.params.id);
    const existing = getOrderForUser(user, id);
    if (!existing) {
      res.status(404).json({ ok: false, error: { code: 'ORDER_NOT_FOUND', message: `No order "${id}" for this user.` } });
      return;
    }
    const order = forceAdvanceOrder(id);
    res.json({ ok: true, order });
  });

  // GET /api/orders/:id/stream — Server-Sent Events with live status pushes (G3)
  router.get('/:id/stream', (req, res) => {
    const user = currentUser(res);
    const id = String(req.params.id).toUpperCase();
    const initial = getOrderForUser(user, id);
    if (!initial) {
      res.status(404).json({ ok: false, error: { code: 'ORDER_NOT_FOUND', message: `No order "${id}" for this user.` } });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    };
    const unsubscribe = orderBus.subscribe((evt) => {
      if (evt.userId !== user.id || evt.order.id !== id) return;
      send('order', evt.order);
      if (evt.order.status === 'DELIVERED' || evt.order.status === 'CANCELLED') cleanup();
    });
    const heartbeat = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, 15000);
    req.on('close', cleanup);
    send('order', initial);
    if (initial.status === 'DELIVERED' || initial.status === 'CANCELLED') cleanup();
  });

  return router;
}

/** Convenience: track via REST (same logic as the MCP track_order tool). */
export function createTrackRouter(): Router {
  const router = Router();
  router.use(requireAuth);
  router.get('/', (req, res) => {
    sendResult(res, trackOrder(currentUser(res), {}));
  });
  router.get('/:id', (req, res) => {
    const rawId = (req.params as Record<string, string | undefined>).id;
    const id = rawId ? String(rawId) : undefined;
    sendResult(res, trackOrder(currentUser(res), { order_id: id }));
  });
  return router;
}

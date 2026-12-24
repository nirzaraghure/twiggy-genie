import assert from 'node:assert/strict';
import test from 'node:test';
import { addToCart } from '../src/core/cart.js';
import { closeDatabase, openDatabase } from '../src/db/index.js';
import { forceAdvanceOrder, placeOrder, previewOrder, updateOrderWithCart } from '../src/core/orders.js';
import { createUser } from '../src/core/users.js';

test('adds cart items to an active order and rejects updates after out for delivery', async () => {
  await openDatabase(':memory:');
  try {
    const user = await createUser({
      name: 'Order Update Test',
      email: 'order-update-test@twiggy.test',
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
      budget: 500,
    });

    assert.equal((await addToCart(user, { dish_id: 'D0001', quantity: 1 })).ok, true);
    const preview = await previewOrder(user);
    assert.equal(preview.ok, true);
    if (!preview.ok || !preview.confirmation_id) throw new Error('preview failed');
    const placed = await placeOrder(user, { confirmation_id: preview.confirmation_id });
    assert.equal(placed.ok, true);
    if (!placed.ok || !placed.order) throw new Error('place failed');

    assert.equal((await addToCart(user, { dish_id: 'D0006', quantity: 2 })).ok, true);
    const updated = await updateOrderWithCart(user, placed.order.id);
    assert.equal(updated.ok, true);
    if (!updated.ok) throw new Error(updated.message);
    assert.equal(updated.order.item_count, 3);
    assert.equal(updated.order.items.length, 2);
    assert.equal(updated.cart.items.length, 0);

    await forceAdvanceOrder(placed.order.id);
    await forceAdvanceOrder(placed.order.id);
    await forceAdvanceOrder(placed.order.id);
    assert.equal((await addToCart(user, { dish_id: 'D0006', quantity: 1 })).ok, true);
    const rejected = await updateOrderWithCart(user, placed.order.id);
    assert.equal(rejected.ok, false);
    if (rejected.ok) throw new Error('expected update to be rejected');
    assert.equal(rejected.code, 'ORDER_CANNOT_BE_UPDATED');
  } finally {
    await closeDatabase();
  }
});

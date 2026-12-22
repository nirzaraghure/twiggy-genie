import { EventEmitter } from 'node:events';
import type { Order } from './schemas.js';

export interface OrderEvent {
  userId: string;
  order: Order;
}

/** In-process pub/sub for order status changes (simulator -> chat SSE streams). */
class OrderBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }

  publish(event: OrderEvent): void {
    this.emit('order', event);
  }

  subscribe(listener: (event: OrderEvent) => void): () => void {
    this.on('order', listener);
    return () => this.off('order', listener);
  }
}

export const orderBus = new OrderBus();

import { EventEmitter } from 'node:events';

export type UserEvent =
  | { type: 'order_status'; order_id: string; status: string; restaurant: string; at: string }
  | { type: 'cart_updated' };

const bus = new EventEmitter();
bus.setMaxListeners(0);

export const publish = (userId: string, event: UserEvent): void => { bus.emit(userId, event); };
export const subscribe = (userId: string, fn: (e: UserEvent) => void): (() => void) => {
  bus.on(userId, fn);
  return () => { bus.off(userId, fn); };
};

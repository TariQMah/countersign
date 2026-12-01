import type { ActionType } from '../config/schemas.js';
import type { Handler } from './types.js';

/** Action type → handler. Actions without a handler are refused with not_implemented. */
export const HANDLERS: Partial<Record<ActionType, Handler>> = {};

export function registerHandler(action: ActionType, handler: Handler): void {
  HANDLERS[action] = handler;
}

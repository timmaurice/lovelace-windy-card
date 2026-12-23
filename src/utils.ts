import type { WindyCardConfig } from './types.js';

/**
 * Dispatches a custom event with an optional detail value.
 *
 * @param node The element to dispatch the event from.
 * @param type The name of the event.
 * @param detail The detail value to pass with the event.
 * @param options The options for the event.
 */
export const fireEvent = <T>(node: HTMLElement, type: string, detail?: T, options?: CustomEventInit<T>): void => {
  const event = new CustomEvent(type, { bubbles: true, cancelable: false, composed: true, ...options, detail });
  node.dispatchEvent(event);
};

/** Brings an older or hand-written config into the shape both the card and the editor work with. */
export function normalizeConfig(config: WindyCardConfig): WindyCardConfig {
  const newConfig = { ...config };
  if (newConfig.zone_entity && !newConfig.location) {
    newConfig.location = newConfig.zone_entity;
  }
  delete newConfig.zone_entity;

  if (newConfig.overlay_loop) {
    if (typeof newConfig.overlay_loop === 'string') {
      newConfig.overlay_loop = (newConfig.overlay_loop as string)
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else if (!Array.isArray(newConfig.overlay_loop)) {
      newConfig.overlay_loop = [];
    }
  }

  return newConfig;
}

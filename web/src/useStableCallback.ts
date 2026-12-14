import { useCallback, useRef } from 'react';

/**
 * A function with a stable identity that always runs the newest closure.
 *
 * The message list is memoized per bubble; passing inline arrows from the chat
 * pane defeated that, so every keystroke in the composer re-rendered all ~80
 * visible bubbles. Handlers passed down now keep one identity while still
 * seeing current state.
 */
export function useStableCallback<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(((...args: Parameters<T>) => ref.current(...args)) as T, []);
}

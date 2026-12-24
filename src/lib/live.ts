/** How messages from the socket are folded into what is already on screen. */

import type { DSMAlert, GridState } from "./types";

/** Two hours of replay at one reading a minute. */
export const MAX_TRACE = 120;

/** Composite identity of an alert. */
export const alertKey = (alert: { id: string; tick: number }) => alert.id + alert.tick;

/**
 * Add a reading to the trace. A gap (the socket was down) or a rewind (a reset, a restarted server)
 * starts a new trace, because joining the ends would draw minutes nobody received.
 */
export function extendTrace(prev: GridState[], state: GridState): GridState[] {
  const last = prev.at(-1);
  if (last && state.tick !== last.tick + 1) return [state];
  return [...prev, state].slice(-MAX_TRACE);
}

/**
 * Put a delivered alert at the top of the feed. A resend delivers the same alert twice; the first
 * delivery is the one the server times the answer from, so it is the one kept.
 */
export function mergeArrival(prev: DSMAlert[], alert: DSMAlert): DSMAlert[] {
  return prev.some((a) => alertKey(a) === alertKey(alert)) ? prev : [alert, ...prev];
}

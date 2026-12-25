/** How messages from the socket are folded into what is already on screen. */

import type { DSMAlert, GridState, PersistedAlert } from "./types";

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

/**
 * A persisted alert, back in the shape the UI already renders. Its delivery is placed on this
 * phone's clock by age, because a phone minutes out from the server would close the alert early.
 */
export function fromPersisted(row: PersistedAlert, now: number): DSMAlert {
  return {
    id: row.alert_id,
    tick: row.tick,
    timestamp: row.timestamp,
    severity: row.severity,
    parameter: row.parameter,
    title: row.title,
    message: row.message,
    incentive: row.incentive ?? undefined,
    value: row.value,
    threshold: row.threshold,
    reward_idr_per_kwh: row.reward_idr_per_kwh,
    // Must be copied, or a *restored* alert loses what it asks for and the pre-answer preview reads
    // "no bill credit applies to this alert" for one worth thousands of rupiah.
    expected_shed_kwh: row.expected_shed_kwh,
    duration_minutes: row.duration_minutes,
    target_reduction_w: row.target_reduction_w,
    received_at: row.delivered_ago_ms != null ? now - row.delivered_ago_ms : undefined,
  };
}

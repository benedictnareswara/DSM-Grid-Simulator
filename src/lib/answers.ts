/**
 * What a household's alert card shows. An answer only counts once the gateway has echoed it back,
 * so a tap is never shown as an answer until the server has recorded one.
 */

import type { DSMAlert, IncentiveModel } from "./types";
import { DELIVERY_GRACE_MS } from "./constants";
import { DEFAULT_THROTTLE_WINDOW_MINUTES } from "@/server/grid/constants";

export type Answer = "accepted" | "declined";

/** Why an answer is back in the household's hands. */
export type AnswerFailure =
  | "gateway-down" // the server had no gateway to hand it to
  | "unconfirmed" // the gateway took it and never echoed it
  | "no-server" // the request got no reply
  | "server-error"; // the server replied, but could not take the answer

/** An answer tapped on this device. */
export interface Tap {
  action: Answer;
  /** When it was tapped, then when the server handed it to the gateway: the wait is timed from here. */
  since: number;
  relayed?: boolean;
  failure?: AnswerFailure;
  /** The server refused it, in its own words: the window has closed, or there is no such alert. */
  refused?: string;
}

export type CardState =
  | { phase: "open" }
  | { phase: "sending"; action: Answer }
  | { phase: "failed"; action: Answer; reason: AnswerFailure }
  | { phase: "answered"; action: Answer }
  /** No longer answerable. `unsent` is an answer that was tapped but never got through. */
  | { phase: "closed"; refused?: string; unsent?: Answer };

/** When the server stops taking answers to this alert, or null if its delivery time is unknown. */
export function closesAt(alert: DSMAlert): number | null {
  if (alert.received_at == null) return null;
  return alert.received_at + (alert.duration_minutes ?? DEFAULT_THROTTLE_WINDOW_MINUTES) * 60_000;
}

/** `recorded` is the answer the server holds, from history or echoed through the gateway. */
export function cardState(
  alert: DSMAlert,
  tap: Tap | undefined,
  recorded: Answer | undefined,
  now: number
): CardState {
  const waiting = tap && !tap.failure && !tap.refused && now < tap.since + DELIVERY_GRACE_MS;
  // Changing an answer given on another device: still on its way until the echo agrees.
  if (waiting && recorded !== tap.action) return { phase: "sending", action: tap.action };
  // Late or not, a recorded answer outranks this device's opinion of whether it arrived.
  if (recorded) return { phase: "answered", action: recorded };
  if (tap?.refused) return { phase: "closed", refused: tap.refused };

  const closes = closesAt(alert);
  if (closes !== null && now >= closes) return { phase: "closed", unsent: tap?.action };
  if (tap) {
    const reason = tap.failure ?? (tap.relayed ? "unconfirmed" : "no-server");
    return { phase: "failed", action: tap.action, reason };
  }
  return { phase: "open" };
}

/** Whether the household still has something to decide. */
export const needsAnswer = (state: CardState) => state.phase === "open" || state.phase === "failed";

/** The best speed bonus an answer given now would still earn. */
export function speedBonusLeft(
  alert: DSMAlert,
  model: IncentiveModel | null,
  now: number
): { multiplier: number; label: string } | null {
  if (alert.received_at == null) return null;
  const waited = (now - alert.received_at) / 1000;
  return model?.response_bonus_tiers.find((t) => waited <= t.max_seconds) ?? null;
}

/** The next moment any card would read differently without a new message, or null if none will. */
export function nextChange(
  alerts: DSMAlert[],
  taps: Record<string, Tap>,
  model: IncentiveModel | null,
  now: number
): number | null {
  const times = Object.values(taps).map((t) => t.since + DELIVERY_GRACE_MS);
  for (const alert of alerts) {
    if (alert.received_at == null) continue;
    times.push(closesAt(alert)!);
    for (const tier of model?.response_bonus_tiers ?? []) {
      // A tier includes its last second, so it is gone just after.
      times.push(alert.received_at + tier.max_seconds * 1000 + 1);
    }
  }
  const ahead = times.filter((t) => t > now);
  return ahead.length ? Math.min(...ahead) : null;
}

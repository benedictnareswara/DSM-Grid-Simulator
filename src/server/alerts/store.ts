/** Writing alerts and responses. */

import { and, desc, eq, isNotNull, isNull, lt, lte, ne, type SQL } from "drizzle-orm";
import type { DSMAlert } from "@/lib/types";
import type { Conn, DB } from "../db/client";
import { alertResponses, alerts, type AlertRow } from "../db/schema";
import { DEFAULT_THROTTLE_WINDOW_MINUTES } from "../grid/constants";

// Enough to cover the streak multiplier's cap with room to spare.
const STREAK_LOOKBACK = 50;

type AlertLike = Partial<DSMAlert> & { id?: string };

/** Parse a timestamp that came back through the gateway. */
function parseIso(value: string | null | undefined): Date {
  if (!value) return new Date();
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  const d = new Date(hasZone ? value : `${value}Z`);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function alertColumns(a: AlertLike) {
  return {
    alertId: String(a.id ?? "").slice(0, 64),
    tick: Math.trunc(Number(a.tick ?? 0)),
    timestamp: String(a.timestamp ?? "").slice(0, 64),
    severity: String(a.severity ?? "info").slice(0, 16),
    parameter: String(a.parameter ?? "").slice(0, 32),
    title: String(a.title ?? "").slice(0, 255),
    message: String(a.message ?? ""),
    incentive: a.incentive ?? null,
    value: Number(a.value ?? 0),
    threshold: Number(a.threshold ?? 0),
    rewardIdrPerKwh: a.reward_idr_per_kwh ?? null,
    expectedShedKwh: Number(a.expected_shed_kwh || 0),
    // Absent means "predates the throttle model", which isn't "hold zero watts".
    durationMinutes: a.duration_minutes != null ? Math.trunc(Number(a.duration_minutes)) : null,
    targetReductionW: a.target_reduction_w != null ? Number(a.target_reduction_w) : null,
  };
}

function load(db: DB, alertId: string, tick: number | null | undefined): AlertRow | undefined {
  const where = tick != null ? and(eq(alerts.alertId, alertId), eq(alerts.tick, Math.trunc(tick))) : eq(alerts.alertId, alertId);
  return db.select().from(alerts).where(where).orderBy(desc(alerts.triggeredAt)).limit(1).get();
}

/** The alert as it goes on the wire, rebuilt from the stored row. Null if unknown or cleared by a reset. */
export function storedAlert(db: DB, alertId: string, tick: number): DSMAlert | null {
  const row = load(db, alertId, tick);
  if (!row || row.clearedAt) return null;
  return {
    id: row.alertId,
    tick: row.tick,
    timestamp: row.timestamp,
    severity: row.severity as DSMAlert["severity"],
    parameter: row.parameter,
    title: row.title,
    message: row.message,
    incentive: row.incentive ?? undefined,
    value: row.value,
    threshold: row.threshold,
    reward_idr_per_kwh: row.rewardIdrPerKwh,
    expected_shed_kwh: row.expectedShedKwh,
    duration_minutes: row.durationMinutes,
    target_reduction_w: row.targetReductionW,
    auto_push_status: null,
  };
}

/** Whether a household may answer: it must have been delivered, and its window must still be open. */
export function answerability(db: DB, alertId: string, now = Date.now()): "open" | "closed" | "unknown" {
  const row = deliveredAlert(db, alertId);
  if (!row?.deliveredAt) return "unknown";
  const windowMs = (row.durationMinutes ?? DEFAULT_THROTTLE_WINDOW_MINUTES) * 60_000;
  return now < row.deliveredAt.getTime() + windowMs ? "open" : "closed";
}

/** The alert an answer refers to: only one the gateway delivered and no reset has cleared. */
function deliveredAlert(db: Conn, alertId: string): AlertRow | undefined {
  return db
    .select()
    .from(alerts)
    .where(and(eq(alerts.alertId, alertId), isNotNull(alerts.deliveredAt), isNull(alerts.clearedAt)))
    .orderBy(desc(alerts.deliveredAt))
    .limit(1)
    .get();
}

/** Insert the alert as triggered. Idempotent on (alert_id, tick). */
export function recordTrigger(db: DB, alert: AlertLike): void {
  if (!alert.id) return;
  try {
    db.insert(alerts).values(alertColumns(alert)).onConflictDoNothing().run();
  } catch (err) {
    console.error("[DB] recordTrigger failed:", err);
  }
}

/** Record a push attempt, creating the row first if it's somehow missing. */
export function markPushed(
  db: DB,
  alert: AlertLike,
  pushedBy: string | null,
  autoPushed: boolean,
  relayed: boolean,
): void {
  const alertId = String(alert.id ?? "");
  if (!alertId) return;
  try {
    const row = load(db, alertId, alert.tick);
    if (!row) {
      db.insert(alerts)
        .values({
          ...alertColumns(alert),
          pushedAt: new Date(),
          pushedBy,
          autoPushed,
          pushAttempts: 1,
          pushRelayed: relayed,
        })
        .onConflictDoNothing()
        .run();
      return;
    }
    db.update(alerts)
      .set({
        pushedAt: new Date(),
        pushedBy,
        autoPushed,
        pushRelayed: relayed,
        pushAttempts: (row.pushAttempts ?? 0) + 1,
        // A Resend un-ignores: a row that is both ignored and pushed reads as neither.
        ignoredAt: null,
        ignoredBy: null,
      })
      .where(eq(alerts.id, row.id))
      .run();
  } catch (err) {
    console.error("[DB] markPushed failed:", err);
  }
}

/**
 * Stamp delivered_at: the gateway confirmed it relayed this alert. False means it must not go on to
 * phones: there is no such alert, or it was ignored or cleared while the gateway had it.
 */
export function markDelivered(db: DB, alert: AlertLike): boolean {
  const alertId = String(alert.id ?? "");
  if (!alertId) return false;
  try {
    const row = load(db, alertId, alert.tick);
    if (!row || row.ignoredAt || row.clearedAt) return false;
    if (!row.deliveredAt) db.update(alerts).set({ deliveredAt: new Date() }).where(eq(alerts.id, row.id)).run();
    return true;
  } catch (err) {
    console.error("[DB] markDelivered failed:", err);
    return false;
  }
}

/** Set or clear the operator's Ignore. A delivered alert is already on phones, so it can't be ignored. */
export function markIgnored(
  db: DB,
  alertId: string,
  tick: number | null,
  ignoredBy: string | null,
  ignored = true,
): "ok" | "unknown" | "delivered" {
  if (!alertId) return "unknown";
  try {
    const row = load(db, alertId, tick);
    if (!row) return "unknown";
    if (ignored && row.deliveredAt) return "delivered";
    db.update(alerts)
      .set({ ignoredAt: ignored ? new Date() : null, ignoredBy: ignored ? ignoredBy : null })
      .where(eq(alerts.id, row.id))
      .run();
    return "ok";
  } catch (err) {
    console.error("[DB] markIgnored failed:", err);
    return "unknown";
  }
}

/**
 * This household's run of accepts, newest answer first, stopping at the first decline. `before`
 * narrows it to the answers that count towards one alert's bonus.
 */
export function acceptStreak(db: Conn, userId: string, before?: SQL): number {
  const rows = db
    .select({ accepted: alertResponses.accepted })
    .from(alertResponses)
    .innerJoin(alerts, eq(alerts.id, alertResponses.alertId))
    // Cleared alerts are gone from the household's view, so they can't prop up a run it can't see.
    .where(and(eq(alertResponses.userId, userId), isNull(alerts.clearedAt), before))
    .orderBy(desc(alertResponses.respondedAt))
    .limit(STREAK_LOOKBACK)
    .all();
  const firstDecline = rows.findIndex((r) => !r.accepted);
  return firstDecline === -1 ? rows.length : firstDecline;
}

/**
 * Upsert this household's answer (one vote per household) and snapshot its streak. Returns whether
 * there was a delivered alert to answer and no newer answer to it.
 */
export function recordResponse(
  db: DB,
  alertId: string,
  userId: string,
  accepted: boolean,
  respondedAt?: string | null,
): boolean {
  if (!alertId || !userId) return false;
  try {
    return db.transaction((tx) => {
      const alertRow = deliveredAlert(tx, alertId);
      if (!alertRow) {
        console.log(`[DB] recordResponse: no delivered alert ${alertId}`);
        return false;
      }
      const previous = tx
        .select()
        .from(alertResponses)
        .where(and(eq(alertResponses.alertId, alertRow.id), eq(alertResponses.userId, userId)))
        .get();
      const when = parseIso(respondedAt);
      // Two gateways can hold one answer each, so an older one may be echoed after its replacement.
      if (previous && previous.respondedAt > when) return false;
      // Repeating the same answer changes nothing, so the first tap keeps its time and its bonus.
      if (previous?.accepted === accepted) return true;

      // A changed answer counts only accepts of alerts that came before this one: otherwise going
      // back to flip an old alert would earn it the streak built up since.
      const earlier = previous
        ? lt(alerts.deliveredAt, alertRow.deliveredAt!)
        : lte(alertResponses.respondedAt, when);
      // A decline breaks the run (0); an accept counts itself (first accept = 1).
      const streak = accepted ? acceptStreak(tx, userId, and(ne(alerts.id, alertRow.id), earlier)) + 1 : 0;
      tx.insert(alertResponses)
        .values({ alertId: alertRow.id, userId, accepted, respondedAt: when, streakAtResponse: streak })
        .onConflictDoUpdate({
          target: [alertResponses.alertId, alertResponses.userId],
          set: { accepted, respondedAt: when, streakAtResponse: streak },
        })
        .run();
      return true;
    });
  } catch (err) {
    console.error("[DB] recordResponse failed:", err);
    return false;
  }
}

/** Reset hides history rather than deleting it: a mid-demo reset shouldn't destroy the record. */
export function clearHistory(db: DB): void {
  try {
    db.update(alerts).set({ clearedAt: new Date() }).where(isNull(alerts.clearedAt)).run();
  } catch (err) {
    console.error("[DB] clearHistory failed:", err);
  }
}

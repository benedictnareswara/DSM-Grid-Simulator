import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { UserProfile } from "@/lib/types";
import { acceptStreak } from "@/server/alerts/store";
import { approverName, loadTarget, type IdParams } from "@/server/admin";
import { auditLog } from "@/server/db/schema";
import { reliability } from "@/server/grid/incentives";
import { pyRound } from "@/server/grid/pyround";
import { participationRows, participationWhere, toParticipation } from "@/server/history";
import { json, requireAdmin, route } from "@/server/http";
import { auditEntry, userOut } from "@/server/serialize";

/** How many answers and audit entries the page lists. The totals cover all of them. */
const RECENT = 50;

/** Everything the account page shows: profile, answers, reliability and audit trail. */
export const GET = route<IdParams>(async (req, { rt, params }) => {
  await requireAdmin(req, rt);
  const user = loadTarget(rt.db, (await params).id);

  const entries = toParticipation(rt.db, participationRows(rt.db, participationWhere({ user_id: user.id })));
  const accepted = entries.filter((e) => e.accepted);
  const credit = accepted.reduce((s, e) => s + (e.credit_idr ?? 0), 0);
  const totalKwh = accepted.reduce((s, e) => s + (e.expected_shed_kwh ?? 0), 0);

  // Reliability reads every answer (a fast "no" isn't dependable).
  const latencies = entries
    .map((e) => e.latency_seconds)
    .filter((x): x is number => x != null)
    .sort((a, b) => a - b);
  const medianLatency = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null;
  const acceptRate = entries.length ? accepted.length / entries.length : 0.0;

  const audit = rt.db
    .select()
    .from(auditLog)
    .where(and(isNull(auditLog.clearedAt), or(eq(auditLog.targetId, user.id), eq(auditLog.actorUserId, user.id))))
    .orderBy(desc(auditLog.createdAt))
    .limit(RECENT)
    .all();

  const profile: UserProfile = {
    user: userOut(user, approverName(rt.db, user)),
    accepted_count: accepted.length,
    declined_count: entries.length - accepted.length,
    estimated_credit_idr: pyRound(credit, 2),
    total_kwh: pyRound(totalKwh, 3),
    reliability_score: reliability(acceptRate, medianLatency),
    accept_rate: pyRound(acceptRate, 4),
    median_latency_seconds: medianLatency,
    current_streak: acceptStreak(rt.db, user.id),
    recent_responses: entries.slice(0, RECENT),
    recent_audit: audit.map(auditEntry),
  };
  return json(profile);
});

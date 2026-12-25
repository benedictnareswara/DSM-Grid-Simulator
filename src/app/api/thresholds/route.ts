import { z } from "zod";
import type { Thresholds } from "@/lib/types";
import { recordAudit } from "@/server/audit";
import { AUDIT } from "@/server/db/schema";
import { clientIp, json, readBody, requireAdmin, route } from "@/server/http";

// Every trip point is a positive quantity; zero or below would hold its gate permanently open or shut.
const threshold = z.number().positive().nullish();
const Body = z.object({
  peak_load_ratio: threshold,
  freq_deviation_hz: threshold,
  reserve_margin_critical_pct: threshold,
  low_renewable_fraction: threshold,
  emergency_score: threshold,
  price_spike_ratio: threshold,
});

export const GET = route(async (req, { rt }) => {
  await requireAdmin(req, rt);
  return json(rt.simulator.control.thresholds);
});

/** Retune what the engine alerts on. */
export const POST = route(async (req, { rt }) => {
  const admin = await requireAdmin(req, rt);
  const body = await readBody(req, Body);
  const updates = Object.fromEntries(Object.entries(body).filter(([, v]) => v != null)) as Partial<Thresholds>;
  const control = rt.simulator.control;
  const previous = Object.fromEntries(Object.keys(updates).map((k) => [k, control.thresholds[k as keyof Thresholds]]));
  control.updateThresholds(updates);
  const current = { ...control.thresholds };

  recordAudit(rt.db, AUDIT.SIM_THRESHOLDS, {
    actor: admin,
    targetType: "simulation",
    targetLabel: "thresholds",
    detail: { from: previous, to: updates },
    ip: clientIp(req),
  });
  rt.hub.broadcastThresholds(current);
  return json({ message: "Thresholds updated", thresholds: current });
});

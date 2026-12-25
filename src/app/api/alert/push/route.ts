import { z } from "zod";
import { markPushed, storedAlert } from "@/server/alerts/store";
import { gatewayDetail, recordAudit } from "@/server/audit";
import { AUDIT } from "@/server/db/schema";
import { ApiError, clientIp, json, readBody, requireAdmin, route } from "@/server/http";

// Dashboards post the whole alert back, but only its identity is read: what goes out is the stored
// row, so a push can't alter the wording, the reward or the watts asked for.
const Body = z.object({ id: z.string().min(1).max(64), tick: z.number().int() });

/** The operator pushes an alert through the gateway. */
export const POST = route(async (req, { rt }) => {
  const admin = await requireAdmin(req, rt);
  const { id, tick } = await readBody(req, Body);
  const alert = storedAlert(rt.db, id, tick);
  if (!alert) throw new ApiError(404, "no_such_alert", "That alert is not in the history.");
  const connected = rt.hub.gatewayConnected;

  markPushed(rt.db, alert, admin.id, false, connected);
  recordAudit(rt.db, AUDIT.ALERT_PUSH, {
    actor: admin,
    targetType: "alert",
    targetId: alert.id,
    targetLabel: alert.title,
    detail: { severity: alert.severity, tick: alert.tick, ...gatewayDetail(rt.hub) },
    ip: clientIp(req),
  });
  rt.hub.relayAlertToGateway(alert);
  return json({
    message: connected ? "Alert relayed to ESP32 gateway" : "No ESP32 gateway connected — alert was not delivered",
    esp32_connected: connected,
  });
});

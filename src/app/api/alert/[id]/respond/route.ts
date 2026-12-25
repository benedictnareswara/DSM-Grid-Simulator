import { z } from "zod";
import { answerability } from "@/server/alerts/store";
import { gatewayDetail, recordAudit } from "@/server/audit";
import { AUDIT } from "@/server/db/schema";
import { ApiError, clientIp, json, qBool, readQuery, requireConsumer, route } from "@/server/http";

const Query = z.object({ accepted: qBool });

/** A household accepts or declines, routed through the gateway. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { rt, params }) => {
  const user = await requireConsumer(req, rt);
  const { id } = await params;
  const { accepted } = readQuery(req, Query);
  const connected = rt.hub.gatewayConnected;

  // With no gateway the answer goes nowhere whatever it was for, and the phone needs to hear that.
  if (connected) {
    const state = answerability(rt.db, id);
    if (state === "unknown") throw new ApiError(404, "no_such_alert", "That alert was never delivered to you.");
    if (state === "closed") throw new ApiError(410, "alert_closed", "The time for answering this alert has passed.");
  }

  recordAudit(rt.db, AUDIT.ALERT_RESPOND, {
    actor: user,
    targetType: "alert",
    targetId: id,
    targetLabel: id,
    // Not which way they answered: the operator may only learn that from the gateway's echo.
    detail: gatewayDetail(rt.hub),
    ip: clientIp(req),
  });
  rt.hub.relayResponseToGateway({
    alert_id: id,
    accepted,
    // Zone-aware UTC: the gateway echoes this string back verbatim.
    responded_at: new Date().toISOString(),
    user_id: user.id,
    username: user.username,
  });
  return json({
    message: connected ? "Response relayed to ESP32 gateway" : "No ESP32 gateway connected — response was not delivered",
    alert_id: id,
    accepted,
    esp32_connected: connected,
  });
});

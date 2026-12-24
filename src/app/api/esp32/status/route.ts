import { currentUser, json, route } from "@/server/http";

/** Whether a gateway is connected, and whether it is the simulated one. */
export const GET = route(async (req, { rt }) => {
  await currentUser(req, rt);
  return json({ connected: rt.hub.gatewayConnected, simulated: rt.hub.gatewaySimulated });
});

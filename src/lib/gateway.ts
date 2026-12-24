/** The one reading of the gateway's state, shared by the operator console and the household app. */

export type GatewayState = "up" | "simulated" | "down" | "unknown";

/** What the server last said about the gateway over this tab's socket. */
export interface GatewayReport {
  connected: boolean;
  /** The attached gateway is a program standing in for the board. */
  simulated: boolean;
}

/** Null when this tab's socket is down or has not said yet: silence is not the same as "down". */
export function gatewayState(report: GatewayReport | null): GatewayState {
  if (!report) return "unknown";
  if (!report.connected) return "down";
  return report.simulated ? "simulated" : "up";
}

/** Whether alerts and answers can get through. A simulated gateway carries them like a real one. */
export const canRelay = (gateway: GatewayState) => gateway === "up" || gateway === "simulated";

export const GATEWAY_LABEL: Record<GatewayState, string> = {
  up: "Up",
  simulated: "Simulated",
  down: "Down",
  unknown: "Unknown",
};

export const GATEWAY_HINT: Record<GatewayState, string> = {
  up: "The ESP32 gateway is connected and carrying alerts.",
  simulated:
    "A program is standing in for the ESP32 gateway. Alerts and answers flow, but no board is involved and no load is switched.",
  down: "No gateway is connected. Alerts are dropped, not queued.",
  unknown: "This page is not connected to the server, so it cannot tell.",
};

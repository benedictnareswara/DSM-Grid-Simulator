/**
 * The WebSocket hub: three pools of sockets (admin, consumer, gateway) and what each is allowed to
 * hear. Alerts and answers only cross via the gateway's echo; with no gateway, nothing is delivered.
 */

import { WebSocket } from "ws";
import type { DSMAlert, GridState, SimulationStatus, Thresholds } from "@/lib/types";

export type Pool = "admin" | "consumer" | "gateway";

export interface Identity {
  user_id: string;
  username: string;
  role: string;
}

export interface ResponsePayload {
  alert_id: string;
  accepted: boolean;
  responded_at: string;
  user_id: string;
  username: string;
}

/** One attached gateway, and what it has been handed but not echoed yet. */
interface GatewayLink {
  simulated: boolean;
  alerts: Map<string, DSMAlert>;
  responses: Map<string, ResponsePayload>;
}

// A gateway that never echoes must not grow these without bound; the oldest hand-off goes first.
const MAX_UNECHOED = 500;

const alertKey = (id: unknown, tick: unknown) => `${id}@${tick}`;
const responseKey = (r: Record<keyof ResponsePayload, unknown>) =>
  JSON.stringify([r.alert_id, r.user_id, r.accepted, r.responded_at]);

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  if (map.size > MAX_UNECHOED) map.delete(map.keys().next().value!);
}

function take<T>(map: Map<string, T> | undefined, key: string): T | null {
  const value = map?.get(key) ?? null;
  map?.delete(key);
  return value;
}

/** WebSocket close code meaning "your session is bad: stop retrying and sign in again". */
export const WS_UNAUTHORIZED = 4401;

export class Hub {
  readonly pools: Record<Pool, Set<WebSocket>> = {
    admin: new Set(),
    consumer: new Set(),
    gateway: new Set(),
  };
  // Who is behind each dashboard socket.
  readonly identities = new Map<WebSocket, Identity>();

  private readonly links = new Map<WebSocket, GatewayLink>();

  /**
   * The one gateway that alerts and answers are handed to. A real board always beats a simulated
   * one; between equals the newest wins, because a rebooted board is back before its old socket has
   * timed out. The others stay attached as standbys.
   */
  private get activeGateway(): WebSocket | null {
    let best: WebSocket | null = null;
    for (const [ws, link] of this.links) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!best || !link.simulated || this.links.get(best)!.simulated) best = ws;
    }
    return best;
  }

  /** Whether a gateway is attached: the gate every alert path checks. */
  get gatewayConnected(): boolean {
    return this.activeGateway !== null;
  }

  /** Whether the gateway in use is `npm run gateway:sim` rather than a board. */
  get gatewaySimulated(): boolean {
    const active = this.activeGateway;
    return active !== null && this.links.get(active)!.simulated;
  }

  connectGateway(ws: WebSocket, simulated: boolean): void {
    this.links.set(ws, { simulated, alerts: new Map(), responses: new Map() });
    this.connect(ws, "gateway");
  }

  connect(ws: WebSocket, pool: Pool, identity?: Identity): void {
    this.pools[pool].add(ws);
    if (identity) this.identities.set(ws, identity);
    const who = identity ? ` [${identity.username}]` : this.links.get(ws)?.simulated ? " [simulated]" : "";
    console.log(`[WS] ${pool} client connected${who}. ${this.counts()}`);

    if (pool === "gateway") {
      this.broadcastGatewayStatus();
    } else if (pool === "consumer") {
      this.broadcastClientCount();
      // Lets the phone tell "no alerts because the grid is calm" apart from "no alerts because
      // nothing can reach me".
      this.sendTo(ws, this.gatewayStatusMsg(), "consumer");
    } else {
      // A dashboard opened while the gateway is already up would otherwise show it offline until
      // the next change.
      this.sendTo(ws, this.gatewayStatusMsg(), "admin");
      this.sendTo(ws, this.clientCountMsg(), "admin");
    }
  }

  disconnect(ws: WebSocket, pool: Pool): void {
    const had = this.pools[pool].delete(ws);
    this.identities.delete(ws);
    this.links.delete(ws);
    if (!had) return;
    console.log(`[WS] ${pool} client disconnected. ${this.counts()}`);
    this.announcePoolChange(pool);
  }

  private counts(): string {
    return `Admin: ${this.pools.admin.size}, Consumer: ${this.pools.consumer.size}, Gateway: ${this.pools.gateway.size}`;
  }

  // ── Telemetry ──────────────────────────────────────────────────────────────

  /** Admins get the tick with its alerts. */
  broadcastTick(state: GridState, alerts: DSMAlert[]): void {
    this.sendToPool("admin", JSON.stringify({ type: "tick", state, alerts }));
    this.sendToPool("consumer", JSON.stringify({ type: "tick", state, alerts: [] }));
  }

  // ── The gateway-brokered alert path ────────────────────────────────────────

  /** An approved alert goes ONLY to the gateway. Without one, it's dropped. Returns whether it left. */
  relayAlertToGateway(alert: DSMAlert): boolean {
    const gateway = this.activeGateway;
    if (!gateway) return false;
    remember(this.links.get(gateway)!.alerts, alertKey(alert.id, alert.tick), alert);
    this.sendTo(gateway, JSON.stringify({ type: "relay_alert", alert }), "gateway");
    return true;
  }

  /**
   * Match a gateway's echo to the alert this server handed to that same gateway, once. The echo is
   * only the confirmation: what phones are sent is the server's own copy.
   */
  takeEchoedAlert(ws: WebSocket, echo: { id?: unknown; tick?: unknown }): DSMAlert | null {
    return take(this.links.get(ws)?.alerts, alertKey(echo.id, echo.tick));
  }

  /** The same for an answer: the echo has to repeat exactly what was handed over. */
  takeEchoedResponse(ws: WebSocket, echo: Record<string, unknown>): ResponsePayload | null {
    return take(this.links.get(ws)?.responses, responseKey(echo as Record<keyof ResponsePayload, unknown>));
  }

  /** Drop everything in flight, so an echo that lands after a reset can't refill an emptied feed. */
  forgetInFlight(): void {
    for (const link of this.links.values()) {
      link.alerts.clear();
      link.responses.clear();
    }
  }

  /** Only called when the gateway echoes `forward_alert`. */
  broadcastPushedAlert(alert: DSMAlert): void {
    this.sendToPool("consumer", JSON.stringify({ type: "pushed_alert", alert }));
  }

  /**
   * Tell dashboards the gateway confirmed an alert, so they refetch instead of showing the row as
   * it stood a second earlier.
   */
  notifyAdminDelivered(alertId: string, tick: number | null): void {
    this.sendToPool("admin", JSON.stringify({ type: "alert_delivered", alert_id: alertId, tick }));
  }

  /** A household's answer goes ONLY to the gateway. Without one, the admin never hears it. */
  relayResponseToGateway(response: ResponsePayload): boolean {
    const gateway = this.activeGateway;
    if (!gateway) return false;
    remember(this.links.get(gateway)!.responses, responseKey({ ...response }), response);
    this.sendTo(gateway, JSON.stringify({ type: "relay_response", ...response }), "gateway");
    return true;
  }

  /** Only called when the gateway echoes `forward_response`. */
  notifyAdminResponse(response: ResponsePayload): void {
    this.sendToPool("admin", JSON.stringify({ type: "dsm_response", ...response }));
  }

  /** Reflect a household's own answer to their other open devices. */
  echoResponseToHousehold(response: ResponsePayload): void {
    if (!response.user_id) return;
    const msg = JSON.stringify({
      type: "my_response",
      alert_id: response.alert_id,
      accepted: Boolean(response.accepted),
      responded_at: response.responded_at,
    });
    for (const [ws, ident] of this.identities) {
      if (this.pools.consumer.has(ws) && ident.user_id === response.user_id) {
        this.sendTo(ws, msg, "consumer");
      }
    }
  }

  // ── Control-plane messages (carry no alert content) ────────────────────────

  private gatewayStatusMsg(): string {
    // `esp32_status` is the historical wire name; the pages switch on it.
    return JSON.stringify({
      type: "esp32_status",
      connected: this.gatewayConnected,
      simulated: this.gatewaySimulated,
    });
  }

  broadcastGatewayStatus(): void {
    const msg = this.gatewayStatusMsg();
    this.sendToPool("admin", msg);
    this.sendToPool("consumer", msg);
    // Tells a simulated gateway whether it is in use or standing by. Boards aren't sent this.
    const active = this.activeGateway;
    for (const [ws, link] of [...this.links]) {
      if (link.simulated) this.sendTo(ws, JSON.stringify({ type: "gateway_role", active: ws === active }), "gateway");
    }
  }

  private clientCountMsg(): string {
    // `consumers` = sockets an alert fans out to; `households` = distinct people behind them.
    const households = new Set<string>();
    for (const [ws, ident] of this.identities) {
      if (this.pools.consumer.has(ws) && ident.user_id) households.add(ident.user_id);
    }
    return JSON.stringify({ type: "client_count", consumers: this.pools.consumer.size, households: households.size });
  }

  broadcastClientCount(): void {
    this.sendToPool("admin", this.clientCountMsg());
  }

  /** A nudge to refetch the account list. Admin pool only; carries no data. */
  broadcastAccountsChanged(): void {
    this.sendToPool("admin", JSON.stringify({ type: "accounts_changed" }));
  }

  /** Tell every dashboard to empty its feed. Can only make a client discard data. */
  broadcastSystemReset(): void {
    const msg = JSON.stringify({ type: "system_reset" });
    this.sendToPool("admin", msg);
    this.sendToPool("consumer", msg);
  }

  broadcastStatus(status: SimulationStatus): void {
    const msg = JSON.stringify({ type: "status", data: status });
    this.sendToPool("admin", msg);
    this.sendToPool("consumer", msg);
  }

  sendStatusTo(ws: WebSocket, status: SimulationStatus): void {
    this.sendTo(ws, JSON.stringify({ type: "status", data: status }), "admin");
  }

  broadcastAutopushStatus(enabled: boolean): void {
    this.sendToPool("admin", JSON.stringify({ type: "autopush_status", enabled }));
  }

  sendAutopushStatusTo(ws: WebSocket, enabled: boolean): void {
    this.sendTo(ws, JSON.stringify({ type: "autopush_status", enabled }), "admin");
  }

  /** Operator settings: admin pool only. */
  broadcastThresholds(thresholds: Thresholds): void {
    this.sendToPool("admin", JSON.stringify({ type: "thresholds", data: thresholds }));
  }

  sendThresholdsTo(ws: WebSocket, thresholds: Thresholds): void {
    this.sendTo(ws, JSON.stringify({ type: "thresholds", data: thresholds }), "admin");
  }

  /** Close every socket belonging to one account (suspend, delete, password reset). */
  disconnectUser(userId: string): number {
    const doomed = [...this.identities].filter(([, ident]) => ident.user_id === userId).map(([ws]) => ws);
    for (const ws of doomed) {
      try {
        ws.close(WS_UNAUTHORIZED, "Account access revoked");
      } catch {
        // Already gone.
      }
      this.pools.admin.delete(ws);
      this.pools.consumer.delete(ws);
      this.identities.delete(ws);
    }
    if (doomed.length) {
      console.log(`[WS] Closed ${doomed.length} socket(s) for revoked user ${userId}`);
      this.broadcastClientCount();
    }
    return doomed.length;
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /** Fire the notification disconnect() would have after a reap. */
  private announcePoolChange(pool: Pool): void {
    if (pool === "gateway") this.broadcastGatewayStatus();
    else if (pool === "consumer") this.broadcastClientCount();
  }

  private reap(ws: WebSocket, pool: Pool): void {
    if (this.pools[pool].delete(ws)) {
      this.identities.delete(ws);
      this.links.delete(ws);
      this.announcePoolChange(pool);
    }
  }

  private sendTo(ws: WebSocket, message: string, pool: Pool): void {
    if (ws.readyState !== WebSocket.OPEN) {
      this.reap(ws, pool);
      return;
    }
    ws.send(message, (err) => {
      if (err) this.reap(ws, pool);
    });
  }

  private sendToPool(pool: Pool, message: string): void {
    for (const ws of [...this.pools[pool]]) this.sendTo(ws, message, pool);
  }
}

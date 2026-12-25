/**
 * The two boards modelled in software: the gateway's relay and setpoint cache
 * (firmware/gateway/main.cpp, espnow_link.cpp) and the LCU's timed load (firmware/lcu/main.cpp).
 * No sockets and no timers, so it can be tested; gateway-sim.ts supplies both.
 */

// Mirrors firmware/gateway/config.h.
const THROTTLE_CACHE_SIZE = 8;
// Mirrors firmware/lcu/main.cpp: at or above this target the LCU stops dimming and runs flat out.
const MEASURED_FULL_POWER_W = 2810;

interface CachedSetpoint {
  alertId: string;
  watts: number;
  minutes: number;
  dispatched: boolean;
}

interface LoadEvent {
  alertId: string;
  runLevelPercent: number;
  endsAtMs: number;
}

export interface BenchOptions {
  /** LCU_CAPACITY_W: the load's rated power. */
  capacityW: number;
  /** How many times faster than real time an event window runs. */
  speed?: number;
  now?: () => number;
  log?: (line: string) => void;
}

type Message = Record<string, unknown>;

const text = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const number = (v: unknown, fallback = 0) => (typeof v === "number" ? v : fallback);

export class VirtualBench {
  private readonly cache: CachedSetpoint[] = [];
  private cacheNext = 0;
  private event: LoadEvent | null = null;
  private readonly capacityW: number;
  private readonly speed: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(opts: BenchOptions) {
    this.capacityW = opts.capacityW;
    this.speed = opts.speed ?? 1;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** The command the load is following, or null when it is idle. */
  get activeEvent(): Readonly<LoadEvent> | null {
    return this.event;
  }

  /** One frame from the server. `send` is the reply path back to it. */
  handle(msg: Message, send: (reply: Message) => void): void {
    if (msg.type === "relay_alert" && msg.alert && typeof msg.alert === "object") {
      const alert = msg.alert as Message;
      this.log(`ALERT [${text(alert.severity, "unknown")}] ${text(alert.title, "(no title)")}`);
      this.log(`  ${text(alert.message, "(no message)")}`);
      this.rememberAlert(text(alert.id), number(alert.target_reduction_w), number(alert.duration_minutes));
      send({ type: "forward_alert", alert });
      this.log("  forwarded to the server for households");
    } else if (msg.type === "relay_response") {
      const { alert_id, accepted, responded_at, user_id, username } = msg;
      this.log(`ANSWER ${text(username, "(anonymous)")} ${accepted ? "accepted" : "declined"} ${text(alert_id)}`);
      // The answer goes back first, then the load is commanded, as the firmware does.
      send({ type: "forward_response", alert_id, accepted, responded_at, user_id, username });
      if (accepted) this.dispatchAccepted(text(alert_id));
    }
  }

  private rememberAlert(alertId: string, watts: number, minutes: number): void {
    if (!alertId) return;
    if (watts <= 0 || minutes <= 0) {
      this.log("  carries no setpoint, so accepting it will command nothing");
      return;
    }
    let slot = this.cache.find((c) => c.alertId === alertId);
    if (!slot) {
      slot = { alertId, watts, minutes, dispatched: false };
      this.cache[this.cacheNext] = slot;
      this.cacheNext = (this.cacheNext + 1) % THROTTLE_CACHE_SIZE;
    }
    // A resend refreshes the setpoint but doesn't re-arm an alert that was already commanded.
    slot.watts = watts;
    slot.minutes = minutes;
    this.log(`  setpoint cached: shed ${watts.toFixed(0)} W for ${minutes} min`);
  }

  private dispatchAccepted(alertId: string): void {
    const slot = this.cache.find((c) => c.alertId === alertId);
    if (!slot) {
      this.log(`  no cached setpoint for ${alertId}, nothing commanded`);
      return;
    }
    if (slot.dispatched) {
      this.log(`  ${alertId} already commanded, not sent again (one load, one command per alert)`);
      return;
    }
    if (this.event && this.event.alertId !== alertId) {
      this.log(`  replaces event ${this.event.alertId}, which was still running`);
    }
    const shedPercent = Math.min(Math.max((slot.watts / this.capacityW) * 100, 0), 100);
    const runLevelPercent = 100 - shedPercent;
    slot.dispatched = true;
    this.event = {
      alertId,
      runLevelPercent,
      endsAtMs: this.now() + (slot.minutes * 60_000) / this.speed,
    };
    this.log(
      `LOAD ${this.describe(runLevelPercent)} for ${slot.minutes} min ` +
        `(shedding ${slot.watts.toFixed(0)} W of ${this.capacityW} W)`,
    );
  }

  private describe(percent: number): string {
    if (percent <= 0) return "off";
    const watts = (this.capacityW * percent) / 100;
    const level = `at ${percent.toFixed(1)}%`;
    return watts >= MEASURED_FULL_POWER_W ? `${level}, full power` : `${level}, about ${watts.toFixed(0)} W`;
  }

  /** The boards' loop(): ends the window once its time is up. */
  poll(): void {
    if (!this.event || this.now() < this.event.endsAtMs) return;
    this.log(`LOAD off: event ${this.event.alertId} finished (the LCU idles at zero between commands)`);
    this.event = null;
  }
}

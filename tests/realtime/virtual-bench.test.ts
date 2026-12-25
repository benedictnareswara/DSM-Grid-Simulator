/** The simulated boards must behave as the firmware does (firmware/gateway/espnow_link.cpp). */

import { beforeEach, describe, expect, it } from "vitest";
import { VirtualBench } from "../../scripts/virtual-bench";

const MINUTE = 60_000;
let clock: number;
let log: string[];
let sent: Record<string, unknown>[];
let bench: VirtualBench;

function build(opts: { speed?: number } = {}) {
  clock = 1_000_000;
  log = [];
  sent = [];
  bench = new VirtualBench({ capacityW: 3000, now: () => clock, log: (l) => log.push(l), ...opts });
}
beforeEach(() => build());

const relay = (id: string, watts = 1500, minutes = 60) =>
  bench.handle({ type: "relay_alert", alert: { id, target_reduction_w: watts, duration_minutes: minutes } }, (m) => sent.push(m));
const answer = (id: string, accepted = true, username = "rini") =>
  bench.handle(
    { type: "relay_response", alert_id: id, accepted, responded_at: "2026-01-01T00:00:00.000Z", user_id: "u1", username },
    (m) => sent.push(m),
  );

describe("VirtualBench", () => {
  it("echoes alerts and answers unchanged", () => {
    relay("a");
    answer("a", false);
    expect(sent).toEqual([
      { type: "forward_alert", alert: { id: "a", target_reduction_w: 1500, duration_minutes: 60 } },
      { type: "forward_response", alert_id: "a", accepted: false, responded_at: "2026-01-01T00:00:00.000Z", user_id: "u1", username: "rini" },
    ]);
  });

  it("runs the load at what is left after the shed, and only on an accept", () => {
    relay("a", 750);
    answer("a", false);
    expect(bench.activeEvent).toBeNull();
    answer("a");
    expect(bench.activeEvent).toEqual({ alertId: "a", runLevelPercent: 75, endsAtMs: clock + 60 * MINUTE });
  });

  it("switches the load off when asked for more than it draws", () => {
    relay("a", 9000);
    answer("a");
    expect(bench.activeEvent?.runLevelPercent).toBe(0);
  });

  it("commands one alert once, even after a resend", () => {
    relay("a");
    answer("a");
    clock += 10 * MINUTE;
    const endsAt = bench.activeEvent!.endsAtMs;
    answer("a", true, "budi");
    relay("a", 100);
    answer("a", true, "sari");
    expect(bench.activeEvent).toMatchObject({ runLevelPercent: 50, endsAtMs: endsAt });
    expect(sent).toHaveLength(5);
  });

  it("lets a newer alert replace the one that is running", () => {
    relay("a");
    relay("b", 3000, 30);
    answer("a");
    clock += 5 * MINUTE;
    answer("b");
    expect(bench.activeEvent).toEqual({ alertId: "b", runLevelPercent: 0, endsAtMs: clock + 30 * MINUTE });
  });

  it("remembers eight setpoints and forgets the oldest", () => {
    for (let i = 1; i <= 9; i++) relay(`a${i}`);
    answer("a1");
    expect(bench.activeEvent).toBeNull();
    expect(sent.at(-1)).toMatchObject({ type: "forward_response", alert_id: "a1" });
    answer("a2");
    expect(bench.activeEvent?.alertId).toBe("a2");
  });

  it("ends the event when its window is up, sooner at a higher speed", () => {
    build({ speed: 60 });
    relay("a", 1500, 60);
    answer("a");
    clock += MINUTE - 1;
    bench.poll();
    expect(bench.activeEvent).not.toBeNull();
    clock += 1;
    bench.poll();
    expect(bench.activeEvent).toBeNull();
  });

  it("commands nothing for an alert with no setpoint", () => {
    relay("a", 0);
    relay("b", 1500, 0);
    answer("a");
    answer("b");
    expect(bench.activeEvent).toBeNull();
    expect(sent.map((m) => m.type)).toEqual(["forward_alert", "forward_alert", "forward_response", "forward_response"]);
  });
});

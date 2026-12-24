import { describe, expect, it } from "vitest";
import { plainTitle } from "@/lib/domain";
import { resolveOutcome } from "@/lib/outcome";
import type { DSMAlert } from "@/lib/types";

const alert = { id: "a", tick: 1 } as DSMAlert;

describe("resolveOutcome", () => {
  it("lets the gateway's confirmation override a request that seemed to fail", () => {
    expect(resolveOutcome(alert, "failed-request", { outcome: "pushed" })).toBe("pushed");
    expect(resolveOutcome(alert, "ignored", { outcome: "auto-pushed" })).toBe("auto-pushed");
  });

  it("shows a push as sending only until the database settles it", () => {
    expect(resolveOutcome(alert, "sending", { outcome: "sending" })).toBe("sending");
    expect(resolveOutcome(alert, "sending", { outcome: "failed-gateway" })).toBe("failed-gateway");
  });

  it("does not take autopush handing an alert over for its delivery", () => {
    expect(resolveOutcome({ ...alert, auto_push_status: "sent" }, undefined, undefined)).toBe("sending");
    expect(resolveOutcome({ ...alert, auto_push_status: "esp32_offline" }, undefined, undefined)).toBe("failed-gateway");
  });

  it("reads a stored row with no outcome as still waiting on the operator", () => {
    expect(resolveOutcome({ ...alert, auto_push_status: "sent" }, undefined, { outcome: null })).toBeNull();
  });
});

describe("plainTitle", () => {
  it("drops only a leading pictograph", () => {
    expect(plainTitle("⚡ Peak Load Alert")).toBe("Peak Load Alert");
    expect(plainTitle("🌤️ Low Renewable Generation")).toBe("Low Renewable Generation");
    expect(plainTitle("5 kW over forecast")).toBe("5 kW over forecast");
  });
});

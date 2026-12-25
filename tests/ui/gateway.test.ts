import { describe, expect, it } from "vitest";
import { canRelay, GATEWAY_LABEL, gatewayState } from "@/lib/gateway";

describe("gatewayState", () => {
  it("is unknown, not down, until this tab's socket has said something", () => {
    expect(gatewayState(null)).toBe("unknown");
    expect(gatewayState({ connected: false, simulated: false })).toBe("down");
  });

  it("never reports a program standing in for the board as plainly up", () => {
    expect(gatewayState({ connected: true, simulated: true })).toBe("simulated");
    expect(gatewayState({ connected: true, simulated: false })).toBe("up");
    expect(GATEWAY_LABEL.simulated).not.toBe(GATEWAY_LABEL.up);
  });

  it("does not call a departed simulator simulated", () => {
    expect(gatewayState({ connected: false, simulated: true })).toBe("down");
  });

  it("only offers a resend when something could carry it", () => {
    expect((["up", "simulated", "down", "unknown"] as const).filter(canRelay)).toEqual(["up", "simulated"]);
  });
});

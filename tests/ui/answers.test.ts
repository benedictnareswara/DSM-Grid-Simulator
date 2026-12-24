import { describe, expect, it } from "vitest";
import { cardState, closesAt, needsAnswer, nextChange, speedBonusLeft, type Tap } from "@/lib/answers";
import { DELIVERY_GRACE_MS } from "@/lib/constants";
import type { DSMAlert, IncentiveModel } from "@/lib/types";

const MIN = 60_000;
const alert = { id: "a", tick: 1, received_at: 0, duration_minutes: 60 } as DSMAlert;
const tap = (extra: Partial<Tap> = {}): Tap => ({ action: "accepted", since: MIN, ...extra });
const justAfter = MIN + 1000;
const graceOver = MIN + DELIVERY_GRACE_MS;

describe("cardState", () => {
  it("does not show a tap as an answer until one is recorded", () => {
    expect(cardState(alert, tap(), undefined, justAfter)).toEqual({ phase: "sending", action: "accepted" });
    expect(cardState(alert, tap(), "accepted", justAfter)).toEqual({ phase: "answered", action: "accepted" });
  });

  it("gives the answer back when the gateway never confirms it", () => {
    const state = cardState(alert, tap({ relayed: true }), undefined, graceOver);
    expect(state).toEqual({ phase: "failed", action: "accepted", reason: "unconfirmed" });
    expect(needsAnswer(state)).toBe(true);
  });

  it("does not blame the gateway when the server never replied", () => {
    // A reload mid-answer lands here too: the tap is remembered, its reply is not.
    expect(cardState(alert, tap(), undefined, graceOver)).toMatchObject({ phase: "failed", reason: "no-server" });
  });

  it("believes a confirmation that arrives after it gave up", () => {
    expect(cardState(alert, tap({ failure: "no-server" }), "accepted", graceOver)).toMatchObject({ phase: "answered" });
  });

  it("falls back to the recorded answer when a change to it does not get through", () => {
    expect(cardState(alert, tap(), "declined", justAfter)).toMatchObject({ phase: "sending", action: "accepted" });
    expect(cardState(alert, tap(), "declined", graceOver)).toEqual({ phase: "answered", action: "declined" });
  });

  it("closes when the window ends, and says if an answer was lost", () => {
    expect(cardState(alert, undefined, undefined, 60 * MIN - 1)).toEqual({ phase: "open" });
    expect(cardState(alert, undefined, undefined, 60 * MIN)).toEqual({ phase: "closed", unsent: undefined });
    expect(cardState(alert, tap({ failure: "gateway-down" }), undefined, 60 * MIN)).toEqual({
      phase: "closed",
      unsent: "accepted",
    });
  });

  it("still shows the answer to an alert whose window has passed", () => {
    expect(cardState(alert, undefined, "declined", 90 * MIN)).toEqual({ phase: "answered", action: "declined" });
  });

  it("offers no buttons once the server has refused the alert", () => {
    const state = cardState(alert, tap({ refused: "Too late." }), undefined, justAfter);
    expect(state).toEqual({ phase: "closed", refused: "Too late." });
    expect(needsAnswer(state)).toBe(false);
  });
});

describe("closesAt", () => {
  it("uses the server's two-hour default when the alert carries no window", () => {
    expect(closesAt({ ...alert, duration_minutes: null })).toBe(120 * MIN);
  });

  it("leaves an alert open when its delivery time is unknown", () => {
    const undated = { ...alert, received_at: undefined };
    expect(closesAt(undated)).toBeNull();
    expect(cardState(undated, undefined, undefined, 999 * MIN)).toEqual({ phase: "open" });
  });
});

describe("speedBonusLeft and nextChange", () => {
  const model = {
    response_bonus_tiers: [
      { max_seconds: 120, multiplier: 1.25, label: "within 2 minutes" },
      { max_seconds: 300, multiplier: 1.1, label: "within 5 minutes" },
    ],
  } as IncentiveModel;

  it("only offers a bonus that can still be earned", () => {
    expect(speedBonusLeft(alert, model, 2 * MIN)?.multiplier).toBe(1.25);
    expect(speedBonusLeft(alert, model, 2 * MIN + 1)?.multiplier).toBe(1.1);
    expect(speedBonusLeft(alert, model, 6 * MIN)).toBeNull();
  });

  it("wakes for each tier, the answer's grace, and the close, then rests", () => {
    const seen: number[] = [];
    let now: number | null = 0;
    while ((now = nextChange([alert], { a1: tap() }, model, now)) !== null) seen.push(now);
    expect(seen).toEqual([graceOver, 2 * MIN + 1, 5 * MIN + 1, 60 * MIN]);
  });
});

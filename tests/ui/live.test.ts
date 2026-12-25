import { describe, expect, it } from "vitest";
import { closesAt } from "@/lib/answers";
import { extendTrace, fromPersisted, MAX_TRACE, mergeArrival } from "@/lib/live";
import type { DSMAlert, GridState, PersistedAlert } from "@/lib/types";

const reading = (tick: number) => ({ tick }) as GridState;
const ticks = (trace: GridState[]) => trace.map((s) => s.tick);
const arrival = (id: string, tick: number, received_at: number) => ({ id, tick, received_at }) as DSMAlert;

describe("extendTrace", () => {
  it("joins consecutive readings and drops the oldest past two hours", () => {
    let trace: GridState[] = [];
    for (let t = 0; t <= MAX_TRACE; t++) trace = extendTrace(trace, reading(t));
    expect(trace).toHaveLength(MAX_TRACE);
    expect(trace[0].tick).toBe(1);
  });

  it("starts again after a gap, so it never draws minutes nobody received", () => {
    expect(ticks(extendTrace([reading(4), reading(5)], reading(9)))).toEqual([9]);
  });

  it("starts again after a rewind", () => {
    expect(ticks(extendTrace([reading(4), reading(5)], reading(0)))).toEqual([0]);
  });
});

describe("mergeArrival", () => {
  it("puts the newest first", () => {
    expect(mergeArrival([arrival("a", 1, 0)], arrival("b", 2, 5)).map((a) => a.id)).toEqual(["b", "a"]);
  });

  it("keeps the first delivery of an alert sent twice, because the answer is timed from it", () => {
    expect(mergeArrival([arrival("a", 1, 100)], arrival("a", 1, 900))).toEqual([arrival("a", 1, 100)]);
  });
});

describe("fromPersisted", () => {
  it("keeps an alert open for its whole window on a phone whose clock is an hour ahead", () => {
    const server = Date.parse("2024-01-01T00:10:00Z");
    const phone = server + 60 * 60_000;
    const row = {
      delivered_at: "2024-01-01T00:00:00Z",
      delivered_ago_ms: 10 * 60_000,
      duration_minutes: 30,
    } as PersistedAlert;
    // Ten of its thirty minutes are gone, whatever time the phone thinks it is.
    expect(closesAt(fromPersisted(row, phone))! - phone).toBe(20 * 60_000);
  });
});

/** The replay loop under repeated starts, and when a tick fails. */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as start from "@/app/api/start/route";
import type { Runtime } from "@/server/runtime";
import { ADMIN, bootTestRuntime, call, signIn } from "../helpers";

let rt: Runtime;
let adminToken: string;

beforeAll(async () => {
  rt = await bootTestRuntime();
  adminToken = await signIn(ADMIN.username, ADMIN.password);
});
afterEach(() => {
  rt.simulator.reset();
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the replay loop", () => {
  it("runs once however many times it is started", async () => {
    rt.simulator.setSpeed(50);
    const replies = await Promise.all([1, 2, 3].map(() => call(start.POST, { method: "POST", token: adminToken })));
    expect(replies.filter((r) => r.body.message === "Simulation started")).toHaveLength(1);
    expect(replies.filter((r) => r.body.message === "Simulation already running")).toHaveLength(2);

    // Past the route's guard, a second start must replace the loop rather than add one.
    const step = vi.spyOn(rt.simulator, "step");
    rt.simulator.start();
    rt.simulator.start();
    await sleep(520);
    // Two loops would make about 20 of these, one about 10 plus the two immediate first ticks.
    expect(step.mock.calls.length).toBeLessThanOrEqual(13);
  });

  it("refuses to start past the end of the dataset, and stays finished", async () => {
    rt.simulator.currentTick = rt.simulator.totalTicks;
    const res = await call(start.POST, { method: "POST", token: adminToken });
    expect(res.body.message).toMatch(/exhausted/);
    expect(res.body.status).toMatchObject({ phase: "finished", running: false });
  });

  it("tells dashboards when a tick fails and the run stops", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(rt.simulator, "step").mockImplementation(() => {
      throw new Error("unreadable row");
    });
    const broadcast = vi.spyOn(rt.hub, "broadcastStatus");
    rt.simulator.start();
    await sleep(20);
    expect(rt.simulator.phase).toBe("idle");
    expect(broadcast.mock.calls.at(-1)?.[0]).toMatchObject({ running: false, phase: "idle" });
  });
});

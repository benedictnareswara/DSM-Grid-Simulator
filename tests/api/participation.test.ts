/** The operator's participation log: what its filters find once it is longer than one page. */

import { beforeAll, expect, it } from "vitest";
import * as profile from "@/app/api/audit/user/[id]/route";
import * as participation from "@/app/api/participation/route";
import * as participationCount from "@/app/api/participation/count/route";
import { clearHistory, markDelivered, recordResponse, recordTrigger } from "@/server/alerts/store";
import type { Runtime } from "@/server/runtime";
import type { DSMAlert, ParticipationEntry } from "@/lib/types";
import { ADMIN, addHousehold, bootTestRuntime, call, signIn } from "../helpers";

let rt: Runtime;
let token: string;

function deliver(id: string, tick: number): DSMAlert {
  const alert: DSMAlert = {
    id,
    tick,
    timestamp: "2009-02-22 00:00:00",
    severity: "critical",
    parameter: "price",
    title: "Price Spike Alert",
    message: "",
    value: 1,
    threshold: 1,
  };
  recordTrigger(rt.db, alert);
  markDelivered(rt.db, alert);
  return alert;
}

beforeAll(async () => {
  rt = await bootTestRuntime();
  token = await signIn(ADMIN.username, ADMIN.password);
  const siti = await addHousehold(token, "siti_a");
  const budi = await addHousehold(token, "budi");
  for (let i = 0; i < 4; i++) {
    const alert = deliver(`alert-${i}`, i);
    // Oldest first: siti's only answer is behind all of budi's.
    recordResponse(rt.db, alert.id, i === 0 ? siti.id : budi.id, true, new Date(Date.now() - 60_000 + i).toISOString());
  }
});

const find = async (household: string) => {
  const q = `?limit=2&household=${encodeURIComponent(household)}`;
  const rows = await call(participation.GET, { token, path: `/${q}` });
  const count = await call(participationCount.GET, { token, path: `/${q}` });
  return { names: (rows.body as ParticipationEntry[]).map((r) => r.username), total: count.body.total };
};

it("finds a household whose answers are not on the first page", async () => {
  expect(await find("SIT")).toEqual({ names: ["siti_a"], total: 1 });
});

it("takes the text literally, not as a pattern", async () => {
  expect(await find("%")).toEqual({ names: [], total: 0 });
  expect(await find("_")).toEqual({ names: ["siti_a"], total: 1 });
});

it("counts every answer on the account page, though it lists only the latest", async () => {
  const { id } = await addHousehold(token, "dewi");
  for (let i = 0; i < 60; i++) recordResponse(rt.db, deliver(`dewi-${i}`, 100 + i).id, id, i % 2 === 0);

  const before = await call(profile.GET, { token, params: { id } });
  expect(before.body).toMatchObject({ accepted_count: 30, declined_count: 30 });
  expect(before.body.recent_responses).toHaveLength(50);

  // Like the log and the savings, it starts again after a reset.
  clearHistory(rt.db);
  const after = await call(profile.GET, { token, params: { id } });
  expect(after.body).toMatchObject({ accepted_count: 0, declined_count: 0, total_kwh: 0, recent_responses: [] });
});

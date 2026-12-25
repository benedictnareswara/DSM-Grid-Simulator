/** The operator's participation log: what its filters find once it is longer than one page. */

import { beforeAll, expect, it } from "vitest";
import * as participation from "@/app/api/participation/route";
import * as participationCount from "@/app/api/participation/count/route";
import { markDelivered, recordResponse, recordTrigger } from "@/server/alerts/store";
import type { DSMAlert, ParticipationEntry } from "@/lib/types";
import { ADMIN, addHousehold, bootTestRuntime, call, signIn } from "../helpers";

let token: string;

beforeAll(async () => {
  const rt = await bootTestRuntime();
  token = await signIn(ADMIN.username, ADMIN.password);
  const siti = await addHousehold(token, "siti_a");
  const budi = await addHousehold(token, "budi");
  for (let i = 0; i < 4; i++) {
    const alert: DSMAlert = {
      id: `alert-${i}`,
      tick: i,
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

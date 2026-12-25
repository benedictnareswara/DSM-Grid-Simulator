/**
 * What counts as the gateway confirming something, and what each side is told when it doesn't. The
 * happy path is in gateway.test.ts; these are the ways round it.
 */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as ignore from "@/app/api/alert/[id]/ignore/route";
import * as respond from "@/app/api/alert/[id]/respond/route";
import * as push from "@/app/api/alert/push/route";
import * as alertTest from "@/app/api/alert/test/route";
import * as alertsList from "@/app/api/alerts/route";
import * as mine from "@/app/api/alerts/mine/route";
import * as audit from "@/app/api/audit/route";
import * as profile from "@/app/api/audit/user/[id]/route";
import * as gatewayStatus from "@/app/api/esp32/status/route";
import * as participation from "@/app/api/participation/route";
import * as reset from "@/app/api/reset/route";
import * as savingsMine from "@/app/api/savings/mine/route";
import * as thresholds from "@/app/api/thresholds/route";
import { DELIVERY_GRACE_MS } from "@/lib/constants";
import type { DSMAlert } from "@/lib/types";
import { alerts } from "@/server/db/schema";
import type { Runtime } from "@/server/runtime";
import { addHousehold, ADMIN, bootTestRuntime, call, GATEWAY_TOKEN, signIn, startSocketServer, TestSocket, until } from "../helpers";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let rt: Runtime;
let server: Awaited<ReturnType<typeof startSocketServer>>;
let adminToken: string;
let household: { id: string; token: string };
let admin: TestSocket;
let phone: TestSocket;
const gateways: TestSocket[] = [];

beforeAll(async () => {
  rt = await bootTestRuntime();
  server = await startSocketServer(rt);
  adminToken = await signIn(ADMIN.username, ADMIN.password);
  household = await addHousehold(adminToken, "rini");
});
afterAll(() => server.close());

beforeEach(async () => {
  admin = await TestSocket.open(`${server.url}/ws/admin?token=${adminToken}`);
  phone = await TestSocket.open(`${server.url}/ws/consumer?token=${household.token}`);
  await admin.next("status");
  await phone.next("esp32_status");
});
afterEach(async () => {
  for (const s of [admin, phone, ...gateways.splice(0)]) s.ws.close();
  await until(() => rt.hub.pools.gateway.size + rt.hub.pools.admin.size + rt.hub.pools.consumer.size === 0);
  await call(reset.POST, { method: "POST", token: adminToken });
});

/** ArduinoJson keeps strings, integers and booleans exact, but prints a double to nine digits. */
const reserialised = (value: unknown): Json =>
  JSON.parse(JSON.stringify(value), (_, v) => (typeof v === "number" && !Number.isInteger(v) ? Number(v.toPrecision(9)) : v));

const forwardAlert = (relay: Json) => ({ type: "forward_alert", alert: reserialised(relay.alert) });
/** relayResponse() in the firmware builds its reply field by field, in this order. */
const forwardResponse = ({ alert_id, accepted, responded_at, user_id, username }: Json) => ({
  type: "forward_response", alert_id, accepted, responded_at, user_id, username,
});

/** A gateway that echoes like the board, or stays silent so a test can send the echo itself. */
async function gateway({ echo = true, simulated = false } = {}): Promise<TestSocket> {
  const before = rt.hub.pools.gateway.size;
  const gw = await TestSocket.open(`${server.url}/ws/gateway?token=${GATEWAY_TOKEN}${simulated ? "&simulated=1" : ""}`);
  gateways.push(gw);
  if (echo) {
    gw.ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "relay_alert") gw.send(forwardAlert(msg));
      if (msg.type === "relay_response") gw.send(forwardResponse(msg));
    });
  }
  await until(() => rt.hub.pools.gateway.size > before);
  return gw;
}

/** A frame the server must have read before it reads anything later on the same socket. */
async function settled(socket: TestSocket): Promise<void> {
  const pong = new Promise((r) => socket.ws.once("pong", r));
  socket.ws.ping();
  await pong;
}

async function compose(body: Json = {}): Promise<DSMAlert> {
  const res = await call(alertTest.POST, { token: adminToken, body: { parameter: "emergency", severity: "emergency", ...body } });
  expect(res.status).toBe(200);
  return res.body.alert;
}
const answer = (id: string, accepted = true, token = household.token) =>
  call(respond.POST, { method: "POST", token, path: `/?accepted=${accepted}`, params: { id } });
const list = async (): Promise<Json[]> => (await call(alertsList.GET, { token: adminToken })).body;
const outcome = async (id: string) => (await list()).find((a) => a.alert_id === id)?.outcome;
const answers = async (): Promise<Json[]> => (await call(participation.GET, { token: adminToken })).body;
const pushedTo = (s: TestSocket, id: string) => s.messages.filter((m) => m.type === "pushed_alert" && m.alert.id === id);
const setAlert = (id: string, values: Partial<typeof alerts.$inferInsert>) =>
  rt.db.update(alerts).set(values).where(eq(alerts.alertId, id)).run();

/** Compose, deliver and wait for it on the phone. */
async function deliver(body?: Json): Promise<DSMAlert> {
  const alert = await compose(body);
  await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
  return alert;
}
async function answered(id: string, accepted: boolean): Promise<void> {
  expect((await answer(id, accepted)).status).toBe(200);
  await phone.next("my_response", (m) => m.alert_id === id && m.accepted === accepted);
}

describe("an alert's echo", () => {
  it("is matched after the board has rounded its numbers, and phones get the server's copy", async () => {
    await gateway();
    // A value no whole number of watts or minutes would give.
    const alert = await deliver({ duration_minutes: 7, target_reduction_w: 1234.56789012 });
    setAlert(alert.id, { value: 49.123456789012 });
    const res = await call(push.POST, { token: adminToken, body: alert });
    expect(res.status).toBe(200);
    const again = await phone.next("pushed_alert", (m) => m.alert.id === alert.id && m.alert.value === 49.123456789012);
    expect(again.alert.target_reduction_w).toBe(alert.target_reduction_w);
  });

  it("can't invent an alert or change one", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    gw.send({ type: "forward_alert", alert: { ...alert, id: "invented" } });
    gw.send({ type: "forward_alert", alert: { ...alert, message: "Switch everything off", reward_idr_per_kwh: 9e9 } });
    const seen = await phone.next("pushed_alert");
    expect(seen.alert).toMatchObject({ id: alert.id, message: alert.message, reward_idr_per_kwh: alert.reward_idr_per_kwh });
    expect(pushedTo(phone, "invented")).toEqual([]);
  });

  it("counts once, however often it is repeated", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    for (let i = 0; i < 3; i++) gw.send(forwardAlert({ alert }));
    await settled(gw);
    await settled(phone);
    expect(pushedTo(phone, alert.id)).toHaveLength(1);
  });

  it("only counts from the gateway that was handed the alert", async () => {
    const standby = await gateway({ echo: false });
    const active = await gateway({ echo: false });
    const alert = await compose();
    await active.next("relay_alert");
    standby.send(forwardAlert({ alert }));
    await settled(standby);
    expect(await outcome(alert.id)).toBe("sending");
    active.send(forwardAlert({ alert }));
    await admin.next("alert_delivered", (m) => m.alert_id === alert.id);
  });

  it("does not survive the board reconnecting: the alert ends as failed, and a resend delivers it", async () => {
    const old = await gateway({ echo: false });
    const alert = await compose();
    const relay = await old.next("relay_alert");
    old.ws.terminate();
    await until(() => !rt.hub.gatewayConnected);
    const back = await gateway({ echo: false });
    back.send(forwardAlert(relay));
    await settled(back);
    expect(await outcome(alert.id)).toBe("sending");
    setAlert(alert.id, { pushedAt: new Date(Date.now() - DELIVERY_GRACE_MS - 1) });
    expect(await outcome(alert.id)).toBe("failed-gateway");

    await call(push.POST, { token: adminToken, body: alert });
    back.send(forwardAlert(await back.next("relay_alert")));
    await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
    expect(await outcome(alert.id)).toBe("pushed");
  });

  it("still delivers when it arrives after the grace window", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    setAlert(alert.id, { pushedAt: new Date(Date.now() - DELIVERY_GRACE_MS - 1) });
    expect(await outcome(alert.id)).toBe("failed-gateway");
    gw.send(forwardAlert({ alert }));
    await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
    expect(await outcome(alert.id)).toBe("pushed");
  });

  it("can't deliver an alert the operator ignored while it was in the air", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    await call(ignore.POST, { method: "POST", token: adminToken, path: `/?tick=${alert.tick}`, params: { id: alert.id } });
    gw.send(forwardAlert({ alert }));
    await settled(gw);
    await settled(phone);
    expect(pushedTo(phone, alert.id)).toEqual([]);
    expect(await outcome(alert.id)).toBe("ignored");
  });

  it("can't refill a feed that was reset while it was in the air", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    await call(reset.POST, { method: "POST", token: adminToken });
    gw.send(forwardAlert({ alert }));
    await settled(gw);
    await settled(phone);
    expect(pushedTo(phone, alert.id)).toEqual([]);
  });
});

describe("a household's answer", () => {
  it("can't be invented by the gateway", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    gw.send(forwardAlert({ alert }));
    await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
    await answer(alert.id, false);
    const relay = await gw.next("relay_response");
    gw.send({ ...forwardResponse(relay), accepted: true });
    gw.send({ ...forwardResponse(relay), user_id: "someone-else" });
    await settled(gw);
    expect(await answers()).toEqual([]);
    gw.send(forwardResponse(relay));
    await admin.next("dsm_response");
    expect(await answers()).toMatchObject([{ username: "rini", accepted: false }]);
  });

  it("comes with the alert's age on the server's clock, for a phone whose own clock is wrong", async () => {
    await gateway();
    const alert = await deliver();
    setAlert(alert.id, { deliveredAt: new Date(Date.now() - 60_000) });
    const [row] = (await call(mine.GET, { token: household.token })).body;
    expect(row.delivered_ago_ms).toBeGreaterThanOrEqual(60_000);
    expect(row.delivered_ago_ms).toBeLessThan(65_000);
  });

  it("is refused for an alert that was never delivered", async () => {
    await gateway({ echo: false });
    const alert = await compose();
    const res = await answer(alert.id);
    expect(res.status).toBe(404);
    // The household page reads this field; anything but true shows the answer as not sent.
    expect(res.body.esp32_connected).toBeUndefined();
  });

  it("is refused once the alert's window has passed, and accepted until then", async () => {
    await gateway();
    const alert = await deliver({ duration_minutes: 30 });
    setAlert(alert.id, { deliveredAt: new Date(Date.now() - 29 * 60_000) });
    await answered(alert.id, false);
    setAlert(alert.id, { deliveredAt: new Date(Date.now() - 30 * 60_000) });
    const late = await answer(alert.id, true);
    expect(late.status).toBe(410);
    expect(late.body.detail.code).toBe("alert_closed");
    expect(await answers()).toMatchObject([{ accepted: false }]);
  });

  it("is not readable in the audit log before the gateway echoes it", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    gw.send(forwardAlert({ alert }));
    await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
    await answer(alert.id, true);
    gw.ws.close();
    await until(() => !rt.hub.gatewayConnected);
    await answer(alert.id, true);
    const entries = (await call(audit.GET, { token: adminToken, path: "/?action=alert.respond&limit=2" })).body;
    expect(entries.map((e: Json) => e.detail)).toEqual([{ esp32_connected: false }, { esp32_connected: true }]);
  });

  it("keeps its time and bonus when the same answer is sent again", async () => {
    await gateway();
    const alert = await deliver();
    await answered(alert.id, true);
    const [first] = await answers();
    await new Promise((r) => setTimeout(r, 20));
    const seen = admin.messages.filter((m) => m.type === "dsm_response").length;
    await answer(alert.id, true);
    await until(() => admin.messages.filter((m) => m.type === "dsm_response").length > seen);
    expect((await answers())[0].responded_at).toBe(first.responded_at);
  });
});

describe("an answer changed while the first one is still in the air", () => {
  it("keeps the newer answer when a slower gateway echoes the older one last", async () => {
    const slow = await gateway({ echo: false, simulated: true });
    const alert = await compose();
    slow.send(forwardAlert({ alert }));
    await phone.next("pushed_alert", (m) => m.alert.id === alert.id);
    await answer(alert.id, true);
    const held = await slow.next("relay_response");
    await gateway();
    await new Promise((r) => setTimeout(r, 5));
    await answered(alert.id, false);
    slow.send(forwardResponse(held));
    await settled(slow);
    await settled(phone);
    expect(await answers()).toMatchObject([{ accepted: false }]);
    expect(phone.messages.filter((m) => m.type === "my_response")).toHaveLength(1);
  });
});

describe("the streak", () => {
  const streaks = async () => {
    const saved = (await call(savingsMine.GET, { token: household.token })).body.current_streak;
    const seen = (await call(profile.GET, { token: adminToken, params: { id: household.id } })).body.current_streak;
    expect(seen).toBe(saved);
    return saved;
  };
  /** Deliver n alerts, a minute apart so their order is not down to the clock's resolution. */
  async function feed(n: number): Promise<DSMAlert[]> {
    const sent: DSMAlert[] = [];
    for (let i = 0; i < n; i++) {
      sent.push(await deliver());
      setAlert(sent[i].id, { deliveredAt: new Date(Date.now() - (n - i) * 60_000) });
    }
    return sent;
  }

  it("can't be collected by flipping an old answer", async () => {
    await gateway();
    const [first, ...rest] = await feed(4);
    await answered(first.id, false);
    for (const a of rest) await answered(a.id, true);
    expect(await streaks()).toBe(3);
    await answered(first.id, true);
    const flipped = (await answers()).find((r) => r.alert_id === first.id)!;
    // The first alert had no accepts before it, so it earns none of the later run.
    expect(flipped.streak_at_response).toBe(1);
    expect(await streaks()).toBe(4);
  });

  it("starts again after a reset, for the bonus as well as the figure shown", async () => {
    await gateway();
    for (const a of await feed(2)) await answered(a.id, true);
    expect(await streaks()).toBe(2);
    await call(reset.POST, { method: "POST", token: adminToken });
    expect(await streaks()).toBe(0);
    await answered((await deliver()).id, true);
    expect((await answers())[0].streak_at_response).toBe(1);
    expect(await streaks()).toBe(1);
  });
});

describe("operator requests", () => {
  it("pushes the stored alert, whatever the request says it contains", async () => {
    const gw = await gateway({ echo: false });
    const alert = await compose();
    await call(push.POST, { token: adminToken, body: { ...alert, target_reduction_w: 1, message: "edited" } });
    const relay = await until(() => gw.messages.filter((m) => m.type === "relay_alert").length === 2).then(() => gw.messages.at(-1));
    expect(relay.alert).toEqual(alert);
  });

  it("won't push an alert that isn't in the history", async () => {
    const alert = await compose();
    expect((await call(push.POST, { token: adminToken, body: { ...alert, id: "invented" } })).status).toBe(404);
    await call(reset.POST, { method: "POST", token: adminToken });
    expect((await call(push.POST, { token: adminToken, body: alert })).status).toBe(404);
  });

  it("won't ignore an alert that is already on phones", async () => {
    await gateway();
    const alert = await deliver();
    const res = await call(ignore.POST, { method: "POST", token: adminToken, path: `/?tick=${alert.tick}`, params: { id: alert.id } });
    expect(res.status).toBe(409);
    expect(await outcome(alert.id)).toBe("pushed");
    expect((await call(mine.GET, { token: household.token })).body).toHaveLength(1);
  });

  it("rejects a composed alert that asks for nothing, or for a slipped digit", async () => {
    for (const body of [{ target_reduction_w: 0 }, { target_reduction_w: -500 }, { target_reduction_w: 3e9 }, { duration_minutes: 9000 }]) {
      const res = await call(alertTest.POST, { token: adminToken, body: { parameter: "price", severity: "warning", ...body } });
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
  });

  it("rejects a threshold of zero or below", async () => {
    for (const value of [0, -1]) {
      expect((await call(thresholds.POST, { token: adminToken, body: { peak_load_ratio: value } })).status).toBe(422);
    }
    expect(rt.simulator.control.thresholds.peak_load_ratio).toBe(1.5);
  });
});

describe("real and simulated gateways", () => {
  const status = async () => (await call(gatewayStatus.GET, { token: adminToken })).body;
  const lastPush = async () =>
    (await call(audit.GET, { token: adminToken, path: "/?action=alert.push&limit=1" })).body[0].detail;

  it("says so everywhere when the gateway in use is simulated", async () => {
    expect(await status()).toEqual({ connected: false, simulated: false });
    await gateway({ simulated: true });
    await admin.next("esp32_status", (m) => m.connected && m.simulated);
    await phone.next("esp32_status", (m) => m.connected && m.simulated);
    expect(await status()).toEqual({ connected: true, simulated: true });
    await deliver();
    expect(await lastPush()).toMatchObject({ esp32_connected: true, simulated_gateway: true });
  });

  it("names a simulated gateway in the record of an autopush too", async () => {
    await gateway({ simulated: true });
    const alert = rt.simulator.control.compose(rt.simulator.currentGridState()!, "emergency", "emergency");
    vi.spyOn(rt.simulator.control, "evaluate").mockReturnValueOnce([alert]);
    rt.simulator.setAutopush(true);
    rt.simulator.step();
    rt.simulator.setAutopush(false);
    const [entry] = (await call(audit.GET, { token: adminToken, path: `/?target_id=${alert.id}` })).body;
    expect(entry).toMatchObject({ action: "alert.push", actor_user_id: null, actor_label: "system" });
    expect(entry.detail).toMatchObject({ esp32_connected: true, simulated_gateway: true, auto: true });
  });

  it("does not tell the caller that a board took it", async () => {
    await gateway({ simulated: true });
    const alert = await deliver();
    for (const res of [await call(push.POST, { token: adminToken, body: alert }), await answer(alert.id)]) {
      expect(res.body).toMatchObject({ esp32_connected: true, message: expect.not.stringContaining("ESP32") });
    }
  });

  it.each([["before", true], ["after", false]])("prefers a board that attached %s the simulator", async (_, boardFirst) => {
    const first = await gateway({ simulated: !boardFirst });
    const second = await gateway({ simulated: boardFirst });
    const [board, sim] = boardFirst ? [first, second] : [second, first];
    await sim.next("gateway_role", (m) => m.active === false);
    expect(await status()).toEqual({ connected: true, simulated: false });

    const alert = await deliver();
    expect(board.messages.some((m) => m.type === "relay_alert")).toBe(true);
    expect(sim.messages.some((m) => m.type === "relay_alert")).toBe(false);
    expect(pushedTo(phone, alert.id)).toHaveLength(1);
    expect(await lastPush()).not.toHaveProperty("simulated_gateway");
    // The board is never sent a message type its firmware doesn't know.
    expect(board.messages.some((m) => m.type === "gateway_role")).toBe(false);

    board.ws.close();
    await until(() => sim.messages.at(-1).active === true);
    expect(await status()).toEqual({ connected: true, simulated: true });
  });

  it("uses the newest of two boards, since a rebooted one is back before its old socket times out", async () => {
    const stale = await gateway({ echo: false });
    await gateway();
    await deliver();
    expect(stale.messages.some((m) => m.type === "relay_alert")).toBe(false);
  });
});

/** What one bad client can do to everyone else's sockets: nothing. */

import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Runtime } from "@/server/runtime";
import { addHousehold, ADMIN, bootTestRuntime, GATEWAY_TOKEN, signIn, startSocketServer, TestSocket, until } from "../helpers";

let rt: Runtime;
let server: Awaited<ReturnType<typeof startSocketServer>>;
let householdToken: string;

beforeAll(async () => {
  rt = await bootTestRuntime();
  server = await startSocketServer(rt);
  householdToken = (await addHousehold(await signIn(ADMIN.username, ADMIN.password), "joko")).token;
});
afterAll(() => server.close());

/** Send raw bytes and wait for the server to hang up. */
const raw = (bytes: string) =>
  new Promise<void>((resolve) => {
    const socket = connect(Number(new URL(server.url).port), "127.0.0.1", () => socket.write(bytes));
    socket.on("close", () => resolve());
    socket.on("error", () => {});
  });

describe("the socket server", () => {
  it("survives an upgrade request whose path is not a URL", async () => {
    await raw("GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    const gw = await TestSocket.open(`${server.url}/ws/gateway?token=${GATEWAY_TOKEN}`);
    gw.ws.close();
  });

  it("survives a malformed frame on a dashboard socket", async () => {
    const phone = await TestSocket.open(`${server.url}/ws/consumer?token=${householdToken}`);
    await phone.next("esp32_status");
    // Reserved bits set: not a legal frame.
    (phone.ws as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
    expect(await phone.closed()).toBe(1002);
    await until(() => rt.hub.pools.consumer.size === 0);
  });

  it("closes a socket that sends an oversized frame", async () => {
    const gw = await TestSocket.open(`${server.url}/ws/gateway?token=${GATEWAY_TOKEN}`);
    gw.ws.send("x".repeat(70_000));
    expect(await gw.closed()).toBe(1009);
    await until(() => !rt.hub.gatewayConnected);
  });

  it("ignores a frame that is valid JSON but not an object", async () => {
    const gw = await TestSocket.open(`${server.url}/ws/gateway?token=${GATEWAY_TOKEN}`);
    for (const frame of ["null", "3", '"x"', "[]", '{"type":"forward_alert","alert":null}']) gw.ws.send(frame);
    const pong = new Promise((r) => gw.ws.once("pong", r));
    gw.ws.ping();
    await pong;
    expect(rt.hub.gatewayConnected).toBe(true);
    gw.ws.close();
  });
});

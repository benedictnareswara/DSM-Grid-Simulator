/**
 * `npm run gateway:sim`: a stand-in for the two ESP32 boards, so the whole loop can be tried without
 * hardware. It takes the same socket, token and messages as firmware/gateway/main.cpp, and declares
 * itself with `simulated=1` so the server and both apps can say it isn't a board.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { WebSocket } from "ws";
import { VirtualBench } from "./virtual-bench";

// Mirrors WS_RECONNECT_INTERVAL_MS in firmware/gateway/config.h.
const RECONNECT_MS = 3_000;
const POLL_MS = 100;
const REJECTED = 4401;

const USAGE = `
Usage: npm run gateway:sim -- [options]
  --speed <n>   run event windows n times faster than real time (60: one minute passes in one second)
  --delay <ms>  hold each message this long before echoing it, to imitate the radio round trip
  --url <url>   server address (default ws://localhost:<PORT from .env>)
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function options() {
  try {
    return parseArgs({
      options: {
        speed: { type: "string", default: "1" },
        delay: { type: "string", default: "0" },
        url: { type: "string" },
        help: { type: "boolean", default: false },
      },
    }).values;
  } catch (err) {
    return fail(`${(err as Error).message}\n${USAGE}`);
  }
}

const args = options();
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
if (existsSync(".env")) process.loadEnvFile(".env");

const token = process.env.GATEWAY_TOKEN || fail("GATEWAY_TOKEN is missing. Run `npm run setup` first.");
const capacityW = Number(process.env.LCU_CAPACITY_W || 3000);
const speed = Number(args.speed);
const delayMs = Number(args.delay);
if (!(capacityW > 0)) fail("LCU_CAPACITY_W must be a positive number of watts.");
if (!(speed > 0 && Number.isFinite(speed))) fail(`--speed must be a positive number.\n${USAGE}`);
if (!(delayMs >= 0 && Number.isFinite(delayMs))) fail(`--delay must be zero or more milliseconds.\n${USAGE}`);

const base = args.url ?? `ws://localhost:${process.env.PORT || 3000}`;
const log = (line: string) => console.log(`${new Date().toTimeString().slice(0, 8)} [simulated] ${line}`);

// Outlives reconnects, as the board's memory does.
const bench = new VirtualBench({ capacityW, speed, log });
setInterval(() => bench.poll(), POLL_MS);

let announcedWaiting = false;

function connect(): void {
  const ws = new WebSocket(`${base}/ws/gateway?token=${encodeURIComponent(token)}&simulated=1`);

  ws.on("open", () => {
    announcedWaiting = false;
    log(`connected to ${base}`);
  });
  ws.on("message", (data) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "gateway_role") {
      log(msg.active ? "in use: alerts and answers go through this process" : "standing by: another gateway is in use");
      return;
    }
    const send = (reply: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
    };
    if (delayMs) setTimeout(() => bench.handle(msg, send), delayMs);
    else bench.handle(msg, send);
  });
  ws.on("close", (code) => {
    if (code === REJECTED) fail("The server refused GATEWAY_TOKEN. Is it running with this same .env?");
    if (!announcedWaiting) log(`no connection to ${base}, retrying every ${RECONNECT_MS / 1000} s`);
    announcedWaiting = true;
    setTimeout(connect, RECONNECT_MS);
  });
  // "close" always follows, and handles the retry.
  ws.on("error", () => {});
}

console.log(`
  Simulated gateway and load controller. No hardware is involved.
  Load: ${capacityW} W${speed === 1 ? "" : `, windows run ${speed}x faster`}${delayMs ? `, ${delayMs} ms delay` : ""}
  Both apps should label the gateway as simulated while this is in use. Ctrl-C to stop.
`);
connect();

/**
 * Who may call what. The table must name every handler under src/app/api, so a new route can't be
 * added without deciding who it is for.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { addHousehold, ADMIN, bootTestRuntime, call, signIn } from "../helpers";

type Access = "public" | "signed-in" | "operator" | "household";

const ACCESS: Record<string, Access> = {
  "GET admin/users": "operator",
  "GET admin/users/count": "operator",
  "GET admin/users/[id]": "operator",
  "DELETE admin/users/[id]": "operator",
  "POST admin/users/[id]/approve": "operator",
  "POST admin/users/[id]/password": "operator",
  "POST admin/users/[id]/reinstate": "operator",
  "POST admin/users/[id]/suspend": "operator",
  "POST alert/[id]/ignore": "operator",
  "POST alert/[id]/respond": "household",
  "POST alert/push": "operator",
  "POST alert/test": "operator",
  "GET alerts": "operator",
  "GET alerts/count": "operator",
  "GET alerts/mine": "household",
  "GET audit": "operator",
  "POST audit/clear": "operator",
  "GET audit/count": "operator",
  "GET audit/user/[id]": "operator",
  "POST auth/login": "public",
  "POST auth/logout": "public",
  "GET auth/me": "signed-in",
  "POST auth/refresh": "public",
  "POST auth/register": "public",
  "GET autopush": "operator",
  "POST autopush": "operator",
  "GET esp32/status": "signed-in",
  "GET incentives": "signed-in",
  "GET participation": "operator",
  "GET participation/count": "operator",
  "POST pause": "operator",
  "POST reset": "operator",
  "POST resume": "operator",
  "GET savings": "operator",
  "GET savings/mine": "household",
  "POST speed": "operator",
  "POST start": "operator",
  "GET status": "signed-in",
  "POST stop": "operator",
  "GET thresholds": "operator",
  "POST thresholds": "operator",
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const API = fileURLToPath(new URL("../../src/app/api", import.meta.url));
type Handler = Parameters<typeof call>[0];
const handlers = new Map<string, Handler>();
let adminToken: string;
let householdToken: string;

beforeAll(async () => {
  await bootTestRuntime();
  for (const file of readdirSync(API, { recursive: true, encoding: "utf8" })) {
    if (path.basename(file) !== "route.ts") continue;
    const mod = await import(/* @vite-ignore */ pathToFileURL(path.join(API, file)).href);
    const name = path.dirname(file).split(path.sep).join("/");
    for (const method of METHODS) if (mod[method]) handlers.set(`${method} ${name}`, mod[method]);
  }
  adminToken = await signIn(ADMIN.username, ADMIN.password);
  householdToken = (await addHousehold(adminToken, "tamu")).token;
});

describe("route access", () => {
  it("covers every handler", () => {
    expect([...handlers.keys()].sort()).toEqual(Object.keys(ACCESS).sort());
  });

  // No body or query is sent, so a handler that let the caller in would answer something else (422,
  // 404, 200) and never act on it.
  it.each(Object.entries(ACCESS))("%s is %s", async (key, access) => {
    const [method] = key.split(" ");
    const attempt = async (token?: string) => {
      const res = await call(handlers.get(key)!, { method, token, params: { id: "nobody" } });
      return res.body.detail?.code;
    };
    const refused = ["missing_token", "admin_only", "consumer_only"];

    const anonymous = await attempt();
    if (access === "public") return expect(refused).not.toContain(anonymous);
    expect(anonymous).toBe("missing_token");
    if (access === "operator") expect(await attempt(householdToken)).toBe("admin_only");
    if (access === "household") expect(await attempt(adminToken)).toBe("consumer_only");
  });
});

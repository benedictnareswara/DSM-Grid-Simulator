/** Sign-in and registration limits: what gets in, what gets counted and what gets refused. */

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as password from "@/app/api/admin/users/[id]/password/route";
import * as login from "@/app/api/auth/login/route";
import * as register from "@/app/api/auth/register/route";
import { throttleCheck, throttleRecord } from "@/server/http";
import type { Runtime } from "@/server/runtime";
import { addHousehold, ADMIN, bootTestRuntime, call, signIn } from "../helpers";

let rt: Runtime;
let adminToken: string;

beforeAll(async () => {
  rt = await bootTestRuntime();
  adminToken = await signIn(ADMIN.username, ADMIN.password);
});
beforeEach(() => rt.authAttempts.clear());

const attempt = (pass: string, username = ADMIN.username) => call(login.POST, { body: { username, password: pass } });
const statuses = async (tries: ReturnType<typeof attempt>[]) => (await Promise.all(tries)).map((r) => r.status);

describe("login throttle", () => {
  it("counts parallel guesses, not just finished ones", async () => {
    const results = await statuses(Array.from({ length: 12 }, () => attempt("a-wrong-guess")));
    expect(results.filter((s) => s === 401)).toHaveLength(5);
    expect(results.filter((s) => s === 429)).toHaveLength(7);
  });

  it("does not lock out someone who signs in on five devices at once", async () => {
    expect(await statuses(Array.from({ length: 5 }, () => attempt(ADMIN.password)))).toEqual([200, 200, 200, 200, 200]);
    // Nor does it hold those five against them afterwards.
    for (let i = 0; i < 6; i++) expect((await attempt(ADMIN.password)).status).toBe(200);
  });

  it("lets the right password through after four wrong ones", async () => {
    for (let i = 0; i < 4; i++) expect((await attempt("a-wrong-guess")).status).toBe(401);
    expect((await attempt(ADMIN.password)).status).toBe(200);
  });

  it("does not count a right password against an account still waiting for approval", async () => {
    await call(register.POST, { body: { username: "tunggu", email: "tunggu@example.com", password: "waiting-pass" } });
    for (let i = 0; i < 7; i++) expect((await attempt("waiting-pass", "tunggu")).status).toBe(403);
  });

  it("remembers a bounded number of usernames, forgetting the quietest first", () => {
    const req = new Request("http://localhost/", { headers: { "x-dsm-client-ip": "10.0.0.9" } });
    for (let i = 0; i < 5; i++) throttleRecord(rt, req, "target");
    for (let i = 0; i < 9_999; i++) throttleRecord(rt, req, `made-up-${i}`);
    throttleRecord(rt, req, "target");
    for (let i = 0; i < 5_000; i++) throttleRecord(rt, req, `more-${i}`);
    expect(rt.authAttempts.size).toBe(10_000);
    expect(() => throttleCheck(rt, req, "target")).toThrow(/Too many attempts/);
  });
});

describe("credentials", () => {
  it("measures a new password in bytes, as bcrypt does", async () => {
    // 40 characters, 80 bytes.
    const tooLong = "é".repeat(40);
    const reg = await call(register.POST, { body: { username: "lestari", email: "lestari@example.com", password: tooLong } });
    expect(reg.status).toBe(422);
    const target = await addHousehold(adminToken, "dewi");
    const reset = await call(password.POST, { token: adminToken, params: { id: target.id }, body: { password: tooLong } });
    expect(reset.status).toBe(422);
  });

  it("measures a username without its surrounding spaces", async () => {
    const reg = await call(register.POST, { body: { username: "  a  ", email: "a@example.com", password: "long-enough" } });
    expect(reg.status).toBe(422);
  });

  it("refuses an oversized username or body before doing any work", async () => {
    expect((await attempt("x", "u".repeat(65))).status).toBe(422);
    const big = await attempt("x".repeat(70_000));
    expect(big.status).toBe(413);
    expect(big.body.detail.code).toBe("body_too_large");
  });
});

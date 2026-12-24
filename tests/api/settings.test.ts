/** The .env file: what the server accepts, and what `npm run setup` writes. */

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { env, resetEnvCache } from "@/server/env";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXAMPLE = path.join(ROOT, ".env.example");
const original = { ...process.env };

afterEach(() => {
  process.env = { ...original };
  resetEnvCache();
});

function load(settings: Record<string, string>) {
  Object.assign(process.env, settings);
  resetEnvCache();
  return env();
}

/** Run the real script in `dir` and read back the .env it leaves. */
function setup(dir: string): Record<string, string> {
  const run = spawnSync(process.execPath, [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), path.join(ROOT, "scripts/setup.ts"), "--yes"], {
    cwd: dir,
    env: { NODE_ENV: "test", PATH: process.env.PATH },
    encoding: "utf8",
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return parseEnv(readFileSync(path.join(dir, ".env"), "utf8")) as Record<string, string>;
}

const scratch = () => mkdtempSync(path.join(tmpdir(), "dsm-setup-"));

describe("env()", () => {
  it("refuses the public secrets from .env.example", () => {
    const example = parseEnv(readFileSync(EXAMPLE, "utf8")) as Record<string, string>;
    expect(() => load(example)).toThrow(/JWT_SECRET: still has the placeholder[\s\S]*GATEWAY_TOKEN: still has the placeholder/);
  });

  it("accepts what setup generates", () => {
    const written = setup(scratch());
    expect(load(written).GATEWAY_TOKEN).toBe(written.GATEWAY_TOKEN);
  });
});

describe("npm run setup", () => {
  it("replaces the placeholders of a copied .env.example and closes the file to other users", () => {
    const dir = scratch();
    const file = path.join(dir, ".env");
    copyFileSync(EXAMPLE, file);
    chmodSync(file, 0o644);
    const written = setup(dir);
    expect(() => load(written)).not.toThrow();
    expect(written.ADMIN_PASSWORD).not.toBe("choose-a-password");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("fills in a blank admin name or password, which the server could not start with", () => {
    const dir = scratch();
    writeFileSync(path.join(dir, ".env"), "ADMIN_USERNAME=\nADMIN_PASSWORD=\n");
    const written = setup(dir);
    expect(written.ADMIN_USERNAME).toBe("admin");
    expect(written.ADMIN_PASSWORD).toHaveLength(14);
  });

  it("keeps every secret on a re-run, so flashed boards and sessions stay valid", () => {
    const dir = scratch();
    const first = setup(dir);
    expect(setup(dir)).toEqual(first);
  });
});

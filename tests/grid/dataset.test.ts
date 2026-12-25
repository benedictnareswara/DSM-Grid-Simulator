/** The dataset loader must refuse a damaged file instead of replaying made-up readings. */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadDataset, VALUE_COLUMNS } from "@/server/grid/dataset";

const dir = mkdtempSync(path.join(tmpdir(), "dsm-dataset-"));
const HEADER = ["datetime", ...VALUE_COLUMNS].join(",");
const row = (time: string, values: string[] = VALUE_COLUMNS.map((_, k) => String(k))) => [time, ...values].join(",");

function file(name: string, content: string): string {
  const target = path.join(dir, name);
  writeFileSync(target, content);
  return target;
}

describe("dataset loader", () => {
  it("reads columns by name and timestamps as written", async () => {
    const d = await loadDataset(file("ok.csv", `${HEADER}\n${row("2009-02-22 00:01:00")}\n`));
    expect(d.length).toBe(1);
    expect(d.timestamp(0)).toBe("2009-02-22 00:01:00");
    expect(d.row(0).Voltage).toBe(VALUE_COLUMNS.indexOf("Voltage"));
  });

  it("rejects a blank reading rather than replaying it as zero", async () => {
    const values = VALUE_COLUMNS.map((c) => (c === "Voltage" ? "" : "1"));
    const bad = file("blank.csv", `${HEADER}\n${row("2009-02-22 00:00:00")}\n${row("2009-02-22 00:01:00", values)}\n`);
    await expect(loadDataset(bad)).rejects.toThrow(/line 3: Voltage is not a number/);
  });

  it("rejects a short row, a bad datetime and a file with no rows", async () => {
    await expect(loadDataset(file("short.csv", `${HEADER}\n2009-02-22 00:00:00,1,2\n`))).rejects.toThrow(/line 2/);
    await expect(loadDataset(file("time.csv", `${HEADER}\n${row("22/02/2009")}\n`))).rejects.toThrow(/bad datetime/);
    await expect(loadDataset(file("empty.csv", `${HEADER}\n`))).rejects.toThrow(/no rows/);
  });
});

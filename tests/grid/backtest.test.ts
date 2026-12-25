/** The backtest behind docs/SIGNALS.md: its counts must mean what they are called. */

import { beforeAll, describe, expect, it } from "vitest";
import type { Parameter } from "@/lib/types";
import { ControlLogic } from "@/server/grid/control-logic";
import { Dataset, loadDataset, type Row, SAMPLE_DATASET, VALUE_COLUMNS } from "@/server/grid/dataset";
import { Simulator } from "@/server/grid/simulator";
import { backtest, type BacktestResult, formatReport } from "../../scripts/backtest";

const signal = (r: BacktestResult, parameter: Parameter) => r.signals.find((s) => s.parameter === parameter)!;

/** `length` quiet minutes with a few readings changed; `gapAt` skips five minutes before that tick. */
function handMade(length: number, changes: Record<number, Partial<Row>>, gapAt = Infinity): Dataset {
  const quiet: Partial<Row> = {
    peak_load_ratio: 1,
    reserve_margin_pct: 50,
    renewable_fraction: 0.5,
    tou_base_price_idr: 1000,
    retail_price_idr: 1350,
  };
  const columns = Object.fromEntries(
    VALUE_COLUMNS.map((c) => [c, Float32Array.from({ length }, (_, i) => changes[i]?.[c] ?? quiet[c] ?? 0)]),
  ) as Record<(typeof VALUE_COLUMNS)[number], Float32Array>;
  const start = Date.parse("2009-01-01T00:00:00Z");
  const times = Float64Array.from({ length }, (_, i) => start + (i >= gapAt ? i + 5 : i) * 60_000);
  return new Dataset(length, times, columns, "hand-made");
}

const SPIKE = 3000; // against a 2 × 1350 gate

describe("backtest on a hand-checked case", () => {
  let r: BacktestResult;
  beforeAll(() => {
    r = backtest(
      handMade(
        243,
        {
          0: { freq_deviation_hz: 0.3, retail_price_idr: SPIKE }, // frequency (critical, quiet until 120) beats price
          1: { freq_deviation_hz: 0.6 }, // emergency hidden by that cooldown; price cleared unannounced
          2: { freq_deviation_hz: -0.6, retail_price_idr: SPIKE }, // still the same cooldown; price gets its alert
          119: { freq_deviation_hz: 0.3 }, // last quiet tick, no escalation
          120: { freq_deviation_hz: 0.3 }, // cooldown over: critical again
          240: { freq_deviation_hz: 0.6 }, // cooldown over: announced as an emergency, so not masked
          241: { peak_load_ratio: 1.6, reserve_margin_pct: 8 }, // reserve beats peak load
          242: { peak_load_ratio: 1.6 }, // peak load gets through one tick later: delayed, not lost
        },
        200,
      ),
    );
  });

  it("counts threshold minutes, runs and timestamp gaps", () => {
    expect(r).toMatchObject({ rows: 243, gaps: 1, missing_minutes: 5, minutes_any_over: 8, alerts: 6 });
    expect(signal(r, "frequency")).toMatchObject({ minutes_over: 6, episodes: 3, longest_episode: 3 });
    expect(signal(r, "renewable")).toMatchObject({ minutes_over: 0, alerts: 0 });
  });

  it("counts an escalation as masked once per cooldown, and only when it was hidden", () => {
    expect(signal(r, "frequency")).toMatchObject({
      alerts: 3,
      alerts_by_severity: { info: 0, warning: 0, critical: 2, emergency: 1 },
      masked_escalations: 1,
      masked_emergencies: 1,
      outranked_ticks: 0,
    });
  });

  it("separates being outranked and never announced from being announced late", () => {
    expect(signal(r, "price")).toMatchObject({ alerts: 1, outranked_ticks: 1, lost_to_outranking: 1 });
    expect(signal(r, "peak_load")).toMatchObject({ alerts: 1, outranked_ticks: 1, lost_to_outranking: 0 });
  });

  it("books a cooldown and an outranked signal still open when the data ends", () => {
    const open = backtest(
      handMade(2, { 0: { freq_deviation_hz: 0.3 }, 1: { freq_deviation_hz: 0.6, peak_load_ratio: 1.6, reserve_margin_pct: 8 } }),
    );
    expect(signal(open, "frequency").masked_emergencies).toBe(1);
    expect(signal(open, "peak_load").lost_to_outranking).toBe(1);
  });
});

describe("backtest on the shipped sample", () => {
  let dataset: Dataset;
  let r: BacktestResult;
  beforeAll(async () => {
    dataset = await loadDataset(SAMPLE_DATASET);
    r = backtest(dataset);
  });

  it("agrees with a plain replay through the control logic", () => {
    const sim = new Simulator(null as never, null as never, dataset);
    const over: Record<string, number> = {};
    const alerts: Record<string, number> = {};
    for (let tick = 0; tick < dataset.length; tick++) {
      const state = sim.gridStateAt(tick);
      for (const [parameter, flag] of ControlLogic.GATES) if (state.parameters[flag]) over[parameter] = (over[parameter] ?? 0) + 1;
      for (const a of sim.control.evaluate(state)) {
        const key = `${a.parameter} ${a.severity}`;
        alerts[key] = (alerts[key] ?? 0) + 1;
      }
    }
    expect(Object.fromEntries(r.signals.map((s) => [s.parameter, s.minutes_over]))).toEqual(over);
    const reported = r.signals.flatMap((s) =>
      Object.entries(s.alerts_by_severity).flatMap(([sev, n]) => (n ? [[`${s.parameter} ${sev}`, n]] : [])),
    );
    expect(Object.fromEntries(reported)).toEqual(alerts);
    expect(r.alerts).toBe(Object.values(alerts).reduce((a, b) => a + b, 0));
  });

  it("prints the same report every time", () => {
    expect(formatReport(backtest(dataset))).toBe(formatReport(r));
  });

  // docs/SIGNALS.md quotes these. If this fails, the engine or the sample changed: update the doc too.
  it("still gives the numbers the docs quote", () => {
    expect(r).toMatchObject({ rows: 30_240, minutes_any_over: 20_712, alerts: 521, alerts_per_day: 24.81 });
    expect(r.signals.map((s) => [s.parameter, s.minutes_over, s.alerts, s.lost_to_outranking, s.masked_emergencies])).toEqual([
      ["peak_load", 2712, 88, 8, 0],
      ["frequency", 2626, 199, 0, 79],
      ["reserve_margin", 2, 1, 0, 1],
      ["renewable", 19_171, 57, 0, 0],
      ["emergency", 1280, 117, 35, 2],
      ["price", 1337, 59, 55, 0],
    ]);
  });
});

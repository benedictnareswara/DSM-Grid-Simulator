/** Control-logic behaviour the golden sample never exercises. */

import { beforeAll, describe, expect, it } from "vitest";
import type { GridState } from "@/lib/types";
import { loadDataset, SAMPLE_DATASET } from "@/server/grid/dataset";
import { Simulator } from "@/server/grid/simulator";

let sim: Simulator;
beforeAll(async () => {
  sim = new Simulator(null as never, null as never, await loadDataset(SAMPLE_DATASET));
});

/** A real sample row with its voltage moved. The deviation column is a magnitude, as the pipeline writes it. */
function atVoltage(voltage: number): GridState {
  const state = sim.gridStateAt(0);
  state.measurements.voltage = voltage;
  state.parameters.voltage_deviation_pct = (Math.abs(voltage - 220) / 220) * 100;
  state.parameters.peak_load_ratio = 1;
  return state;
}

describe("emergency alert voltage direction", () => {
  it("says under nominal, with a minus sign, when the voltage is low", () => {
    const { message } = sim.control.compose(atVoltage(198), "emergency", "critical");
    expect(message).toContain("led by voltage: running under nominal by 10.0%");
    expect(message).toContain("(voltage -10.0%");
  });

  it("says over nominal when the voltage is high", () => {
    const { message } = sim.control.compose(atVoltage(242), "emergency", "critical");
    expect(message).toContain("led by voltage: running over nominal by 10.0%");
    expect(message).toContain("(voltage +10.0%");
  });
});

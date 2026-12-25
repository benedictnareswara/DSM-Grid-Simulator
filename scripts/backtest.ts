/**
 * `npm run backtest [-- <file.csv[.gz]>] [--json]`: replays a dataset through the real control logic
 * at the default thresholds and counts what each signal does. Defaults to the shipped sample.
 *
 * The output holds no timings or absolute paths, so the same file always prints the same bytes.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Parameter, Severity, Thresholds } from "@/lib/types";
import { SEVERITIES, SEVERITY_PRIORITY } from "@/server/grid/constants";
import { ControlLogic } from "@/server/grid/control-logic";
import { type Dataset, loadDataset, SAMPLE_DATASET } from "@/server/grid/dataset";
import { Simulator } from "@/server/grid/simulator";

const MINUTES_PER_DAY = 1440;

export interface SignalResult {
  parameter: Parameter;
  minutes_over: number;
  share_pct: number;
  /** Unbroken runs of ticks over the threshold, and the longest one. A timestamp gap doesn't end a run. */
  episodes: number;
  longest_episode: number;
  alerts: number;
  alerts_by_severity: Record<Severity, number>;
  /** Ticks where the signal was over and off cooldown, but another signal took the one alert. */
  outranked_ticks: number;
  /**
   * Times it was outranked and then cleared (or the data ended) before it won a tick, so that
   * crossing was never announced. The next crossing can still raise an alert.
   */
  lost_to_outranking: number;
  /** Cooldowns that hid a higher severity than the alert that started them. Counted once per cooldown. */
  masked_escalations: number;
  /** Of those, the ones that reached `emergency`. */
  masked_emergencies: number;
}

export interface BacktestResult {
  rows: number;
  first_timestamp: string;
  last_timestamp: string;
  /** Replay time: one tick is one simulated minute, whatever the timestamps say. */
  simulated_days: number;
  gaps: number;
  missing_minutes: number;
  thresholds: Thresholds;
  minutes_any_over: number;
  alerts: number;
  alerts_per_day: number;
  alerts_by_severity: Record<Severity, number>;
  alerts_per_day_by_severity: Record<Severity, number>;
  signals: SignalResult[];
}

interface Tracker {
  result: SignalResult;
  run: number;
  outranked: boolean;
  lastSeverity: Severity;
  worstMasked: Severity;
}

const round = (x: number, digits: number) => Number(x.toFixed(digits));
const noAlerts = () => Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;

/** Replay the first `ticks` rows from fresh cooldowns. */
export function backtest(dataset: Dataset, ticks = dataset.length): BacktestResult {
  // Only the row-to-state and evaluate paths run, so the simulator needs no hub or database.
  const sim = new Simulator(null as never, null as never, dataset);
  const { control } = sim;
  const trackers = ControlLogic.GATES.map(
    ([parameter]): Tracker => ({
      result: {
        parameter,
        minutes_over: 0,
        share_pct: 0,
        episodes: 0,
        longest_episode: 0,
        alerts: 0,
        alerts_by_severity: noAlerts(),
        outranked_ticks: 0,
        lost_to_outranking: 0,
        masked_escalations: 0,
        masked_emergencies: 0,
      },
      run: 0,
      outranked: false,
      lastSeverity: "info",
      worstMasked: "info",
    }),
  );
  let anyOver = 0;
  let gaps = 0;
  let missing = 0;
  let previousTime = NaN;

  /** Book what the cooldown now ending hid, before the next alert (or the end of the data) replaces it. */
  const closeCooldown = (t: Tracker) => {
    if (SEVERITY_PRIORITY[t.worstMasked] > SEVERITY_PRIORITY[t.lastSeverity]) {
      t.result.masked_escalations++;
      if (t.worstMasked === "emergency") t.result.masked_emergencies++;
    }
  };

  for (let tick = 0; tick < ticks; tick++) {
    const state = sim.gridStateAt(tick);
    const time = Date.parse(`${state.timestamp.replace(" ", "T")}Z`);
    const skipped = (time - previousTime) / 60_000 - 1;
    if (skipped > 0) {
      gaps++;
      missing += skipped;
    }
    previousTime = time;

    // Cooldowns have to be read before evaluate(), which starts the winner's.
    const cooling = trackers.map((t) => control.isOnCooldown(t.result.parameter, tick));
    const winner = control.evaluate(state)[0];

    let any = false;
    trackers.forEach((t, i) => {
      const { result } = t;
      const [parameter, flag] = ControlLogic.GATES[i];
      if (!state.parameters[flag]) {
        if (t.outranked) result.lost_to_outranking++;
        t.outranked = false;
        t.run = 0;
        return;
      }
      any = true;
      result.minutes_over++;
      if (++t.run === 1) result.episodes++;
      result.longest_episode = Math.max(result.longest_episode, t.run);

      const severity = control.severityFor(parameter, state.parameters);
      if (winner?.parameter === parameter) {
        closeCooldown(t);
        t.outranked = false;
        t.lastSeverity = t.worstMasked = winner.severity;
        result.alerts++;
        result.alerts_by_severity[winner.severity]++;
      } else if (!cooling[i]) {
        t.outranked = true;
        result.outranked_ticks++;
      } else if (SEVERITY_PRIORITY[severity] > SEVERITY_PRIORITY[t.worstMasked]) {
        t.worstMasked = severity;
      }
    });
    if (any) anyOver++;
  }

  for (const t of trackers) {
    closeCooldown(t);
    if (t.outranked) t.result.lost_to_outranking++;
    t.result.share_pct = round((t.result.minutes_over / ticks) * 100, 4);
  }
  const signals = trackers.map((t) => t.result);
  const days = ticks / MINUTES_PER_DAY;
  const bySeverity = noAlerts();
  for (const s of signals) for (const sev of SEVERITIES) bySeverity[sev] += s.alerts_by_severity[sev];
  const alerts = signals.reduce((sum, s) => sum + s.alerts, 0);

  return {
    rows: ticks,
    first_timestamp: dataset.timestamp(0),
    last_timestamp: dataset.timestamp(ticks - 1),
    simulated_days: round(days, 2),
    gaps,
    missing_minutes: missing,
    thresholds: { ...control.thresholds },
    minutes_any_over: anyOver,
    alerts,
    alerts_per_day: round(alerts / days, 3),
    alerts_by_severity: bySeverity,
    alerts_per_day_by_severity: Object.fromEntries(
      SEVERITIES.map((s) => [s, round(bySeverity[s] / days, 3)]),
    ) as Record<Severity, number>,
    signals,
  };
}

// ── Output ───────────────────────────────────────────────────────────────────

const count = (n: number) => n.toLocaleString("en-US");

function table(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows
    .map((r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join("  "))
    .join("\n");
}

export function formatReport(r: BacktestResult): string {
  const over = table([
    ["signal", "minutes over", "share", "episodes", "longest (min)"],
    ...r.signals.map((s) => [
      s.parameter,
      count(s.minutes_over),
      `${s.share_pct.toFixed(4)}%`,
      count(s.episodes),
      count(s.longest_episode),
    ]),
  ]);
  const alerts = table([
    ["signal", "alerts", ...SEVERITIES, "outranked ticks", "lost to outranking", "masked escalations", "to emergency"],
    ...r.signals.map((s) => [
      s.parameter,
      count(s.alerts),
      ...SEVERITIES.map((sev) => count(s.alerts_by_severity[sev])),
      count(s.outranked_ticks),
      count(s.lost_to_outranking),
      count(s.masked_escalations),
      count(s.masked_emergencies),
    ]),
    [
      "total",
      count(r.alerts),
      ...SEVERITIES.map((sev) => count(r.alerts_by_severity[sev])),
      ...(["outranked_ticks", "lost_to_outranking", "masked_escalations", "masked_emergencies"] as const).map((k) =>
        count(r.signals.reduce((sum, s) => sum + s[k], 0)),
      ),
    ],
    ["per day", r.alerts_per_day.toFixed(3), ...SEVERITIES.map((s) => r.alerts_per_day_by_severity[s].toFixed(3)), "", "", "", ""],
  ]);
  return [
    `${count(r.rows)} rows, ${r.first_timestamp} to ${r.last_timestamp}`,
    `${r.simulated_days} simulated days, ${r.gaps} timestamp gaps (${count(r.missing_minutes)} minutes missing)`,
    `At least one signal over its threshold: ${count(r.minutes_any_over)} minutes (${((r.minutes_any_over / r.rows) * 100).toFixed(2)}%)`,
    "",
    over,
    "",
    alerts,
    "",
  ].join("\n");
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { json: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  if (positionals.length > 1) throw new Error("Give at most one dataset file.");
  const file = positionals[0] ?? SAMPLE_DATASET;
  // The loader logs its progress; keep stdout for the result alone.
  console.log = console.error;
  const result = backtest(await loadDataset(file));
  const source = { file: path.basename(file), sha256: await sha256(file) };
  process.stdout.write(
    values.json
      ? `${JSON.stringify({ ...source, ...result }, null, 2)}\n`
      : `${source.file} (sha256 ${source.sha256})\n${formatReport(result)}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

# The six signals: what they measure and where they are weak

How far to trust the numbers behind the alerts. The control flow is in
[ARCHITECTURE.md](ARCHITECTURE.md); this page is about the data and the gates.

## Where the data comes from

**Measured:** the active and reactive power, voltage, current and sub-metering of **one house in
France**, one row per minute from December 2006 to November 2010
([UCI](https://archive.ics.uci.edu/dataset/235)). Everything else is computed from that by
`tools/pipeline/transform.py`, partly with seeded random noise.

- "Neighbourhood demand" is that house × 150. Real houses don't switch their kettles in the same
  minute, so the peaks and steps are far sharper than those of 150 separate homes.
- Voltage is multiplied by 220/230 to sit on a 220 V nominal.
- Gaps of up to 20 minutes are filled by holding the nearest reading. Longer ones are dropped: 15
  jumps, 25,597 minutes in the full set. The replay plays straight across them.

## Trigger rates

`npm run backtest` replays a file through the server's own control logic at the default gates. The
first figure is the shipped three-week sample, the second the full set (2,049,662 rows, after
`npm run data:full`):

```bash
npm run backtest
npm run backtest -- data/full.csv.gz
```

| | Signal | Formula | Default gate | Over the gate, sample / full | Alerts per day, sample / full |
|---|---|---|---|---|---|
| P1 | Peak load | load ÷ 60-minute EMA of load | > 1.5 | 8.97% / 10.02% | 4.2 / 4.9 |
| P2 | Frequency | 50 − 1.0 × (load step ÷ mean load) + noise (σ 0.02 Hz), clipped to 49–51 Hz | more than 0.2 Hz off | 8.68% / 8.94% | 9.5 / 10.2 |
| P3 | Reserve margin | (capacity − demand) ÷ capacity, capacity = 1.05 × highest demand in the full set | < 10% | 2 min / 4 min | 1 / 2 alerts in total |
| P4 | Renewables | (solar half-sine + random wind) ÷ capacity | < 15% | 63.40% / 63.42% | 2.7 / 2.6 |
| P5 | Emergency score | 0.35 × voltage + 0.30 × load step + 0.35 × apparent power, each scaled to 0–1 | > 0.6 | 4.23% / 3.08% | 5.6 / 5.1 |
| P6 | Price | time-of-use base × reserve factor × demand factor, × 3 when P3 or P5 fires in the pipeline | > 2 × normal for the hour | 4.42% / 3.37% | 2.8 / 2.8 |

In P5, full scale is a 5% voltage deviation, a 3σ load step, and 95% of one house's share of
capacity. At least one gate is over for 68.5% (sample) and 69.3% (full) of all minutes. After
cooldowns that leaves 24.8 and 25.6 alerts per simulated day, of which 17.0 and 17.7 are critical
or emergency, the ones autopush would send. That is a lot to ask of a household.

## What each signal is really telling you

**P1 is a ramp detector, not a peak detector.** It compares the load with its own recent average,
so a small house switching on an oven counts. When it fires, the median load is 1.8 kW and the
median reserve margin is 84% (full set). The "forecast" is a baseline: the EMA already includes
the current minute, so nothing is predicted. Dividing by the previous minute's EMA instead would
raise the rate from 10.0% to 10.5%.

**P2 is not a grid frequency.** It is the minute-to-minute load step of one house. With a mean load
of 1.09 kW, a 0.22 kW step is a 0.2 Hz event and a 0.55 kW step is an "emergency", which one kettle
exceeds. A real interconnection has inertia and thousands of loads that average out, and minute
data couldn't show its dynamics anyway. The reading is over 0.5 Hz off for 4.5% of minutes and
pinned to the clip limit for 1.6%.

**P3 almost never fires, by construction.** Capacity is defined from the maximum of the same data,
so only the very highest minutes can get under 10%. It is also hindsight: an operator would not
know the four-year peak in advance.

**P4 reports the clock.** Wind is capped at 10% of capacity and solar is zero from 18:00 to 06:00,
so the share cannot reach 15% at night. The gate is over for 100% of those minutes, and they are
79% of all its minutes. There is no weather data in it.

**P5 carries a constant voltage offset.** The raw voltage averages 240.8 V, not 230 V, and scaling
keeps the ratio, so the mean lands 4.7% above 220 V. The voltage term alone averages 0.30 of the
0.35 it can reach, and a large load step then does the rest. If the deviation were measured from the
data's own mean (still as a share of 220 V), the gate would be over for 0.49% of minutes instead of
3.08%: about five in six emergency minutes come from the offset. The dataset also stores the
deviation without a sign. The server takes the direction from the voltage itself. It is below 220 V
only 0.25% of the time.

**P6 mostly repeats P5.** The ×3 spike applies when P3 or P5 is over its gate *in the pipeline*, so
92% of P6's minutes (63,125 of 68,984) are P3 or P5 minutes. Moving those thresholds on the
dashboard doesn't change the prices already in the file. Because price never rises above a warning
and ranks last among equals, 3,240 of its crossings cleared before it could alert ("lost to
outranking").

## Compared with the Indonesian codes

- [Grid Code 2020](https://jdih.esdm.go.id/storage/document/PM%20ESDM%20No%2020%20Tahun%202020.pdf),
  CC 3.1: nominal 50 Hz, and generators must run continuously from 49 to 51 Hz. The simulated
  frequency is clipped to exactly that range, so no simulated reading ever leaves it. The 0.2 Hz
  gate is a demo choice, not a limit from that clause.
- [Distribution Code 2009](https://jdih.esdm.go.id/storage/document/permen-esdm-04-2009.pdf), CC
  3.0: normal frequency is 49.5 to 50.5 Hz, so P2's emergency level (more than 0.5 Hz off) starts
  where that range ends. Voltage at connection points stays within +5% and −10% of nominal. P5
  treats 5% either way as full scale, so it is stricter than the code on low voltage. The rescaled
  data is above +5% for 42.9% of minutes and never below −10%. Whether a later distribution code
  changes this was not checked.

No reserve requirement was compared, because that section was not read.

## Cooldowns hide emergencies

After a signal alerts, it stays quiet for 60 (emergency), 120 (critical), 300 (warning) or 600
(info) minutes, **even if it gets worse**. The backtest counts the cooldowns that hid a higher
severity than the alert that started them:

| | Sample (21 days) | Full (1,423 days) |
|---|---|---|
| Cooldowns that hid any escalation | 153 | 12,685 |
| of which reached emergency | 82 | 7,421 |
| of those, on frequency | 79 | 7,300 |

On the full set, 7,300 of the 8,415 critical frequency alerts were followed by an emergency reading
that raised nothing. The next frequency alert came a median of 122 minutes after it. The gauges
still show the reading, but no alert is raised, stored or pushed. With real signals this would be a
safety problem; here it mostly hides household load steps.

**Smallest fix, not implemented:** let an emergency through a cooldown that was started by a lower
severity, and end the quiet period at whichever is later, the old end or the emergency's own. Tried
on a copy of the control logic:

| Alerts per day | Sample | Full |
|---|---|---|
| Now | 24.8 | 25.6 |
| Emergency breaks through, later end kept | 28.2 | 30.0 |
| Emergency breaks through, cooldown restarts at 60 minutes | 30.7 | 33.0 |
| Any higher severity breaks through, later end kept | 31.5 | 33.5 |

On the full set the second row costs about 4.4 more alerts a day and leaves no emergency hidden
behind a milder alert. It should be a setting that is off by default, because `tests/parity` freezes
the behaviour of the original Python engine.

## What to change first

These are recommendations. The gates are unchanged so the replay still matches the original engine.

1. Add the emergency break-through above as an option.
2. Rescale voltage by 220/240.8, or measure deviation from a running mean, then set P5's gate again.
3. Compare P4 with what is expected for that hour, so it reports a shortfall and not nightfall.
4. Set P3's capacity from outside the data, such as a transformer rating.
5. Drive P2 from aggregate demand with inertia, or label it "load-step stress" and not frequency.

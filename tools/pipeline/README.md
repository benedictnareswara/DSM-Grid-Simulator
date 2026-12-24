# Data pipeline (optional)

You don't need this to run DSM. The repo ships a ready-made 3-week sample
(`data/sample.csv.gz`), and `npm run data:full` downloads the full 4-year replay.

This Python script derives the replay from the raw UCI "Individual Household
Electric Power Consumption" dataset. The sample is three weeks of the full set
(2009-02-22 to 2009-03-14). Use the script only if you want to change how the
six grid signals are derived (`config.py`) and rebuild the replay yourself.
What the signals can and can't tell you is in
[docs/SIGNALS.md](../../docs/SIGNALS.md).

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r tools/pipeline/requirements.txt

# Download household_power_consumption.zip from
# https://archive.ics.uci.edu/dataset/235 into data/, then:
python tools/pipeline/transform.py        # writes data/full.csv.gz
```

Then set `DATASET=full` in `.env` and restart. Every random step is seeded, so
the same input always gives the same signals.

Your file won't be byte-identical to the published one: it also has nine
intermediate columns (`*_triggered`, `dP_dt`, `system_capacity_kw`,
`power_ramp_zscore`). `npm run data:full` checks the published file's checksum,
so running it again **replaces your rebuild**. Keep a copy, or point `DATASET`
at another path.

The alert thresholds the server uses are not in `config.py`. They are
`DEFAULT_THRESHOLDS` in `src/lib/types.ts`, and the operator can change them
live. The ones here only decide when the pipeline triples the price.

The server reads only these columns: `datetime` plus the 22 listed in
`src/server/grid/dataset.ts`. Extra columns are ignored, but a blank or
non-numeric value in one it reads stops the server with the line number.

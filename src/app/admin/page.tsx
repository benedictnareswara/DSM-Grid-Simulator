"use client";

import { useCallback, useState, useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  playAlertSound,
  apiStart,
  apiPause,
  apiResume,
  apiReset,
  apiSetSpeed,
  apiSetAutopush,
  apiGetAlertHistory,
  apiGetSavings,
  apiGetIncentiveModel,
  errorText,
} from "@/hooks/useGridWebSocket";
import { AccountsPanel } from "./AccountsPanel";
import { useFetched } from "@/hooks/useFetched";
import { canRelay, GATEWAY_HINT, type GatewayState } from "@/lib/gateway";
import { alertKey } from "@/lib/live";
import { isFailed } from "@/lib/outcome";
import { LoadError } from "@/components/LoadError";
import { Notice } from "@/components/Notice";
import { PageHeader } from "@/components/PageHeader";
import { getOperatorVerdict, trippedCount } from "./verdict";
import { useAdminSocket } from "./GridSocketProvider";
import { AlertRow } from "./AlertRow";
import { useAlertOutcomes } from "./useAlertOutcomes";
import { GaugeRail, GridScope } from "./GridScope";
import { Icon } from "@/components/Icon";
import {
  type DSMAlert,
  type DSMResponse,
  type SimulationPhase,
  type PersistedAlert,
} from "@/lib/types";

/* Deferred chunks. */
const GridCharts = dynamic(() => import("./GridCharts").then((m) => m.GridCharts), {
  ssr: false,
  loading: () => <div className="ds-card ds-chart ds-skeleton ds-skeleton--card" />,
});

const ThresholdPanel = dynamic(
  () => import("./ThresholdPanel").then((m) => m.ThresholdPanel),
  { ssr: false }
);

const TestAlertPanel = dynamic(
  () => import("./TestAlertPanel").then((m) => m.TestAlertPanel),
  { ssr: false }
);

const ResetConfirm = dynamic(() => import("./ResetConfirm").then((m) => m.ResetConfirm), {
  ssr: false,
});

// Stable, so the merge below is not redone every render while the history loads.
const NO_ROWS: PersistedAlert[] = [];

export default function AdminDashboard() {
  const {
    connected,
    connectionNonce,
    snapshotLive,
    gridState,
    alerts,
    history,
    responses,
    gateway,
    status,
    autopushEnabled,
    consumerCount,
    resetNonce,
    // The live trip points, over the socket rather than a mount-only fetch — an operator retuning
    // in one tab now relabels the gauges in every other.
    thresholds,
    // Shared with the sidebar rather than opened here.
    historyNonce,
    bumpHistory,
  } = useAdminSocket();

  const [speed, setSpeed] = useState(1000);
  const [serverSpeed, setServerSpeed] = useState<number | null>(null);
  const speedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ what: string; why: string } | null>(null);
  const [confirmReset, setConfirmReset] = useState<"reset" | "restart" | null>(null);
  const [tuning, setTuning] = useState(false);
  const [testing, setTesting] = useState(false);

  // The server is the authority on run state.
  const phase: SimulationPhase = status?.phase ?? "idle";

  // Adjust the slider when the *server's* speed changes (React's documented "adjust state during
  // render" pattern — an effect here would cascade).
  if (status && status.tick_interval_ms !== serverSpeed) {
    setServerSpeed(status.tick_interval_ms);
    setSpeed(status.tick_interval_ms);
  }

  // The feed and participation log, restored from the database. Each alert row carries its own
  // answers, so there is no second participation list to disagree with it.
  const load = useFetched(`history|${resetNonce}`, historyNonce, async (signal) => {
    const settleLive = snapshotLive();
    const rows = await apiGetAlertHistory({ limit: 200 });
    if (!signal.aborted) settleLive();
    return rows;
  });
  const stored = load.data ?? NO_ROWS;
  const savingsLoad = useFetched(`savings|${resetNonce}`, historyNonce, apiGetSavings);
  // Server configuration: nothing an operator or a household does moves it.
  const incentivesLoad = useFetched("incentives", 0, apiGetIncentiveModel);
  // Which half of the feed is showing.
  const [feedView, setFeedView] = useState<"pending" | "all">("pending");

  const { outcomeOf, pushAlert, ignoreAlert, undoIgnore, pushing, problems, clear } =
    useAlertOutcomes({ stored, onMutated: bumpHistory });

  const [nonceSeen, setNonceSeen] = useState(resetNonce);
  if (resetNonce !== nonceSeen) {
    setNonceSeen(resetNonce);
    clear();
  }

  // Alert arrivals are prepended by the WebSocket hook.
  const latestAlertKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const latestAlert = alerts[0];
    if (!latestAlert) return;

    const key = alertKey(latestAlert);
    if (key !== latestAlertKeyRef.current) {
      latestAlertKeyRef.current = key;
      playAlertSound(880, 120);
    }
  }, [alerts]);

  // ── Merge stored and live ── Live arrivals first, then anything from the database not already
  // present, keyed on `id + tick`.
  const liveKeys = new Set(alerts.map(alertKey));
  const storedAsAlerts: DSMAlert[] = stored
    .filter((s) => !liveKeys.has(s.alert_id + s.tick))
    .map((s) => ({
      id: s.alert_id,
      tick: s.tick,
      timestamp: s.timestamp,
      severity: s.severity,
      parameter: s.parameter,
      title: s.title,
      message: s.message,
      incentive: s.incentive ?? undefined,
      value: s.value,
      threshold: s.threshold,
      reward_idr_per_kwh: s.reward_idr_per_kwh,
      expected_shed_kwh: s.expected_shed_kwh,
      // Same "must be copied" rule as the consumer page's fromPersisted(): live arrivals carry
      // these, history has to be given them explicitly.
      duration_minutes: s.duration_minutes,
      target_reduction_w: s.target_reduction_w,
      auto_push_status: s.auto_pushed ? "sent" : null,
    }));
  const feed: DSMAlert[] = [...alerts, ...storedAsAlerts];

  // ── Per-alert answers ── The stored row is the authority.
  const responsesByAlertId = new Map<string, DSMResponse[]>();
  const seenResponse = new Set<string>();

  function addResponse(r: DSMResponse) {
    const identity = r.alert_id + "|" + r.user_id;
    if (seenResponse.has(identity)) return;
    seenResponse.add(identity);
    const list = responsesByAlertId.get(r.alert_id);
    if (list) list.push(r);
    else responsesByAlertId.set(r.alert_id, [r]);
  }

  for (const row of stored) {
    for (const s of row.responses) {
      addResponse({
        alert_id: row.alert_id,
        accepted: s.accepted,
        responded_at: s.responded_at,
        user_id: s.user_id,
        username: s.username,
      });
    }
  }
  for (const r of responses) addResponse(r);

  const allResponses: DSMResponse[] = Array.from(responsesByAlertId.values()).flat();

  /**
   * Run one control action. There is no local state to set on success: every control endpoint
   * broadcasts the new status, which re-renders the buttons here and in any other open tab.
   */
  const control = useCallback(async (what: string, action: () => Promise<unknown>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (err) {
      setProblem({ what, why: errorText(err) });
    }
    setBusy(false);
  }, []);

  const start = useCallback(() => control("start the run", apiStart), [control]);
  const pause = useCallback(() => control("pause the run", apiPause), [control]);
  const resume = useCallback(() => control("resume the run", apiResume), [control]);
  // The server broadcasts system_reset, which is what empties the feeds on this dashboard, every
  // other admin tab, and every household's phone.
  const reset = () => {
    setConfirmReset(null);
    return control("reset the run", apiReset);
  };
  /** Rewind, then run from the top. The only way out of `finished`, and it purges like any reset. */
  const restart = () => {
    setConfirmReset(null);
    return control("restart the run", () => apiReset().then(apiStart));
  };

  /** The slider moves freely and the server hears where it stopped. */
  const changeSpeed = (value: number) => {
    setSpeed(value);
    if (speedTimer.current) clearTimeout(speedTimer.current);
    speedTimer.current = setTimeout(async () => {
      speedTimer.current = null;
      await control("change the speed", () =>
        apiSetSpeed(value).catch((err) => {
          if (serverSpeed !== null) setSpeed(serverSpeed);
          throw err;
        })
      );
    }, 150);
  };

  // Space toggles run/pause — the one action an operator repeats.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.code !== "Space" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "SUMMARY", "A"].includes(el.tagName))
      ) {
        return;
      }
      // An open dialog owns the keyboard.
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      if (busy) return;
      if (phase === "running") void pause();
      else if (phase === "paused") void resume();
      else if (phase === "idle") void start();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phase, busy, start, pause, resume]);

  // Nobody-has-acted and the-gateway-dropped-it are different states but the same *work*, so the
  // feed's default view holds both.
  const failedAlerts = feed.filter((a) => isFailed(outcomeOf(a)));
  const pendingAlerts = feed.filter((a) => {
    const o = outcomeOf(a);
    // "sending" stays in view: it is a second away from either delivered or failed, and a row
    // vanishing mid-flight hides which one it became.
    return o === null || o === "sending" || isFailed(o);
  });

  // What the feed card is showing.
  const visibleAlerts = (feedView === "pending" ? pendingAlerts : feed).slice(0, 40);

  // The page's headline state, and how many parameters are behind it.
  const verdict = getOperatorVerdict(gridState, phase, connected);
  const tripped = trippedCount(gridState);

  // Only offer confirmation when there is something to lose.
  const hasDataToPurge =
    (status?.current_tick ?? 0) > 0 || feed.length > 0 || responses.length > 0;

  return (
    <div className="ds-page">
      <PageHeader
        title="Control room"
        subtitle="Six grid signals for one PLN neighbourhood, replayed a minute at a time."
      />

      {/*
          ── Controls ── One primary button per phase, so no combination of buttons can describe a
          state the backend isn't in.
      */}
      <div className="ds-toolbar">
        {phase === "idle" && (
          <button className="ds-btn ds-btn--primary" onClick={start} disabled={busy}>
            Start
          </button>
        )}
        {phase === "running" && (
          <button
            className="ds-btn ds-btn--primary"
            onClick={pause}
            disabled={busy}
            title="Hold at the current tick. Resume continues from here; Reset rewinds to the start."
          >
            Pause
          </button>
        )}
        {phase === "paused" && (
          <button
            className="ds-btn ds-btn--primary"
            onClick={resume}
            disabled={busy}
            title="Continue from the tick the run is holding at"
          >
            Resume
          </button>
        )}
        {phase === "finished" && (
          <button
            className="ds-btn ds-btn--primary"
            onClick={() => setConfirmReset("restart")}
            disabled={busy}
            title="The dataset is exhausted — this clears every feed, rewinds to tick 0 and runs again"
          >
            Restart
          </button>
        )}

        <button
          className="ds-btn"
          onClick={() => (hasDataToPurge ? setConfirmReset("reset") : void reset())}
          disabled={busy}
          title="Rewind to tick 0 and clear every alert feed, on this dashboard and every connected phone"
        >
          Reset
        </button>

        {/* The six numbers that decide what this whole system considers a problem. */}
        <button
          className="ds-btn"
          onClick={() => setTuning(true)}
          title="Change what counts as a problem — applies to the running engine"
        >
          <Icon name="sliders" size={16} />
          Thresholds
        </button>

        {/*
            Put a chosen parameter and severity in front of a real phone on demand, rather than
            waiting for the dataset to produce one.
        */}
        <button
          className="ds-btn"
          onClick={() => setTesting(true)}
          title="Compose an alert by hand and push it through the gateway — it behaves exactly like a triggered one"
        >
          <Icon name="alerts" size={16} />
          Test alert
        </button>

        <div className="ds-range-group">
          <span className="ds-range-group__label">Speed</span>
          <input
            type="range"
            className="ds-range"
            min={50}
            max={2000}
            step={50}
            aria-label="Tick interval"
            // The slider runs the other way from the interval, so its own number would mislead.
            aria-valuetext={`${speed} ms`}
            value={2050 - speed}
            onChange={(e) => changeSpeed(2050 - Number(e.target.value))}
          />
          <span className="ds-range-group__value">{speed}ms</span>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={autopushEnabled}
          className="ds-switch"
          onClick={() =>
            control(`turn autopush ${autopushEnabled ? "off" : "on"}`, () => apiSetAutopush(!autopushEnabled))
          }
          disabled={busy}
          title={
            autopushEnabled
              ? "Critical and emergency alerts are relayed to the gateway automatically. Warnings still need a manual Push."
              : "Every alert waits for a manual Push. Turn on to auto-relay critical and emergency alerts."
          }
        >
          <span className="ds-switch__track">
            <span className="ds-switch__thumb" />
          </span>
          <span className="ds-switch__label">
            Autopush
            <span className="ds-switch__scope">critical+</span>
          </span>
        </button>

        {/*
            Recovery is one click once the gateway is back, instead of hunting the feed for rows
            that failed while it was down.
        */}
        {failedAlerts.length > 0 && (
          <button
            className="ds-btn ds-btn--sm"
            onClick={() => failedAlerts.forEach((a) => void pushAlert(a))}
            disabled={!canRelay(gateway)}
            title={
              canRelay(gateway)
                ? "Push again every alert no gateway delivered"
                : "There is no gateway to carry them, so a resend would fail too"
            }
          >
            Resend all failed ({failedAlerts.length})
          </button>
        )}
      </div>

      {problem && (
        <Notice tone="error" title={`Could not ${problem.what}`} onDismiss={() => setProblem(null)}>
          {problem.why}
        </Notice>
      )}
      <LinkNotice gateway={gateway} lost={!connected && connectionNonce > 0} />

      <GridScope
        history={history}
        gridState={gridState}
        thresholds={thresholds}
        verdict={verdict}
        tripped={tripped}
        phase={phase}
        status={status}
        connected={connected}
      />

      <GaugeRail gridState={gridState} thresholds={thresholds} stale={!connected} />

      {/* ── Alert feed | charts ── Wider on the left: the feed is the thing with actions on it. */}
      <div className="ds-grid ds-grid--feed">
        <div className="ds-card ds-card--strip ds-card--scroll">
          {/* One card, not two. */}
          <div className="ds-card__head">
            <span className="ds-card__title">Alert feed</span>
            <span className="ds-feedbar">
              <span
                className="ds-segment"
                style={
                  { "--n": 2, "--i": feedView === "pending" ? 0 : 1 } as React.CSSProperties
                }
              >
                <button
                  className="ds-segment__btn"
                  aria-pressed={feedView === "pending"}
                  onClick={() => setFeedView("pending")}
                >
                  Needs action
                  {pendingAlerts.length > 0 && (
                    <span className="ds-segment__count">{pendingAlerts.length}</span>
                  )}
                </button>
                <button
                  className="ds-segment__btn"
                  aria-pressed={feedView === "all"}
                  onClick={() => setFeedView("all")}
                >
                  All
                </button>
              </span>
              <Link href="/admin/alerts" className="ds-card__meta ds-card__meta--link">
                Alert history
              </Link>
            </span>
          </div>

          <div className="ds-card__body ds-feedlist">
            <LoadError what="the alert history" from={load} />
            {visibleAlerts.length === 0 ? (
              // "Nothing here", "still loading" and "failed to load" look identical to an operator,
              // and the wrong one is actively misleading.
              <div className="ds-empty">
                {load.data === null && load.error ? (
                  "Only alerts raised from now on will show here."
                ) : load.loading ? (
                  <>
                    <strong>Loading history…</strong>
                    Restoring the feed from the database.
                  </>
                ) : feedView === "pending" ? (
                  <>
                    <strong>Nothing waiting on you</strong>
                    Alerts needing a Push or an Ignore land here. Switch to All for
                    the ones already settled.
                  </>
                ) : (
                  <>
                    <strong>No alerts yet</strong>
                    Start the simulation to see triggers.
                  </>
                )}
              </div>
            ) : (
              visibleAlerts.map((alert: DSMAlert) => (
                <AlertRow
                  key={alertKey(alert)}
                  alert={alert}
                  outcome={outcomeOf(alert)}
                  isPushing={pushing.has(alertKey(alert))}
                  gateway={gateway}
                  problem={problems[alertKey(alert)]}
                  responses={responsesByAlertId.get(alert.id) ?? []}
                  onPush={pushAlert}
                  onIgnore={ignoreAlert}
                  onUndoIgnore={undoIgnore}
                />
              ))
            )}
          </div>
        </div>

        <GridCharts history={history} savings={savingsLoad} thresholds={thresholds} />
      </div>

      {/* Approvals, full width. */}
      <AccountsPanel />

      {tuning && (
        <ThresholdPanel
          thresholds={thresholds}
          gridState={gridState}
          onClose={() => setTuning(false)}
        />
      )}

      {testing && (
        <TestAlertPanel
          gridState={gridState}
          incentives={incentivesLoad}
          onClose={() => setTesting(false)}
          // A composed alert rides no tick, and `broadcast_pushed_alert` goes to consumers only —
          // so without this refetch the operator fires one and watches the feed do nothing.
          onSent={bumpHistory}
        />
      )}

      {confirmReset && (
        <ResetConfirm
          restart={confirmReset === "restart"}
          tick={status?.current_tick ?? 0}
          alertCount={feed.length}
          responseCount={allResponses.length}
          consumerCount={consumerCount}
          onConfirm={confirmReset === "restart" ? restart : reset}
          onCancel={() => setConfirmReset(null)}
        />
      )}
    </div>
  );
}

/** Says when pushes will not get through, or get through without a real board. */
function LinkNotice({ gateway, lost }: { gateway: GatewayState; lost: boolean }) {
  if (lost) {
    return (
      <Notice tone="error" title="Lost the connection to the server">
        Reconnecting. Readings and alerts on this page are from before it dropped.
      </Notice>
    );
  }
  if (gateway === "down") {
    return (
      <Notice tone="pending" title="No gateway connected">
        Alerts you push now reach nobody: they are dropped, not queued. Power the ESP32 gateway, then resend.
      </Notice>
    );
  }
  if (gateway === "simulated") {
    return <Notice title="The gateway is simulated">{GATEWAY_HINT.simulated}</Notice>;
  }
  return null;
}

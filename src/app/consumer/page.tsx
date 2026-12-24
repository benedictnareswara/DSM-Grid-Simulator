"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  useGridWebSocket,
  playAlertSound,
  apiGetMyAlertHistory,
  apiGetMySavings,
  apiGetIncentiveModel,
} from "@/hooks/useGridWebSocket";
import { useAlertNotifications } from "@/hooks/useAlertNotifications";
import { useAuth } from "@/hooks/useAuth";
import { useFetched } from "@/hooks/useFetched";
import { useTheme } from "@/hooks/useTheme";
import { cardState, needsAnswer, nextChange, speedBonusLeft, type Answer, type CardState } from "@/lib/answers";
import { capturedFraction, getVerdict, idr, kwh, multiplier, plainTitle } from "@/lib/domain";
import type { GatewayState } from "@/lib/gateway";
import { alertKey } from "@/lib/live";
import type { DSMAlert, PersistedAlert, User } from "@/lib/types";
import { GatewayBadge } from "@/components/GatewayBadge";
import { LoadError } from "@/components/LoadError";
import { Metric } from "@/components/Metric";
import { Notice } from "@/components/Notice";
import { ReadingsBadge } from "@/components/ReadingsBadge";
import { Icon, type IconName } from "@/components/Icon";
import { BrinEmblem } from "@/components/Brand";
import { AlertCard } from "./AlertCard";
import { NotificationNotice } from "./NotificationNotice";
import { useAnswers, useNow } from "./useAnswers";

/** A persisted alert, back in the shape the UI already renders. */
function fromPersisted(row: PersistedAlert): DSMAlert {
  return {
    id: row.alert_id,
    tick: row.tick,
    timestamp: row.timestamp,
    severity: row.severity,
    parameter: row.parameter,
    title: row.title,
    message: row.message,
    incentive: row.incentive ?? undefined,
    value: row.value,
    threshold: row.threshold,
    reward_idr_per_kwh: row.reward_idr_per_kwh,
    // Must be copied, or a *restored* alert loses what it asks for and the pre-answer preview reads
    // "no bill credit applies to this alert" for one worth thousands of rupiah.
    expected_shed_kwh: row.expected_shed_kwh,
    duration_minutes: row.duration_minutes,
    target_reduction_w: row.target_reduction_w,
    received_at: row.delivered_at ? Date.parse(row.delivered_at) : undefined,
  };
}

/** Grid conditions in household language, for the savings breakdown. */
const PARAMETER_LABELS: Record<string, string> = {
  peak_load: "Peak demand",
  frequency: "Grid frequency",
  reserve_margin: "Low spare capacity",
  renewable: "Low clean energy",
  emergency: "Grid emergency",
  price: "Price spikes",
};

type Tab = "alerts" | "now" | "savings";

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "alerts", label: "Alerts", icon: "alerts" },
  { id: "now", label: "Now", icon: "now" },
  { id: "savings", label: "Savings", icon: "savings" },
];

export default function ConsumerPage() {
  const { role, user, logout, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!isLoading && role !== "consumer") router.replace("/login");
  }, [isLoading, role, router]);

  if (isLoading || !user || role !== "consumer") return null;
  return <HouseholdApp key={user.id} user={user} onLogout={logout} />;
}

function HouseholdApp({ user, onLogout }: { user: User; onLogout: () => void }) {
  const {
    connected,
    connectionNonce,
    snapshotLive,
    gridState,
    pushedAlerts,
    gateway,
    status,
    resetNonce,
    // Answers this household gave, here or on another device, echoed back through the gateway.
    remoteDecisions,
  } = useGridWebSocket({ clientType: "consumer", maxAlerts: 100 });
  const notifications = useAlertNotifications();
  // Follows the phone's light and dark setting while the app stays open.
  useTheme();

  const [tab, setTab] = useState<Tab>("alerts");
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const { taps, answer } = useAnswers(user.id, resetNonce);

  // Everything stored is refetched when the socket opens, because nothing sent while it was down is
  // replayed, and a reset empties all of it.
  const history = useFetched(`alerts|${resetNonce}`, connectionNonce, async (signal) => {
    const settleLive = snapshotLive();
    const rows = await apiGetMyAlertHistory();
    if (!signal.aborted) settleLive();
    const answers: Record<string, Answer> = {};
    for (const row of rows) {
      if (row.my_response != null) answers[row.alert_id] = row.my_response ? "accepted" : "declined";
    }
    return { alerts: rows.map(fromPersisted), answers };
  });
  const answered = Object.values(remoteDecisions)
    .map((d) => d.respondedAt)
    .join();
  const savingsLoad = useFetched(`savings|${resetNonce}`, `${connectionNonce}|${answered}`, apiGetMySavings);
  // Without the model only the speed and streak hints go missing, so its failure is not reported.
  const model = useFetched("model", 0, apiGetIncentiveModel).data;

  // A stored row wins over the live copy: it carries the delivery time the server judges by.
  const stored = history.data?.alerts ?? [];
  const storedKeys = new Set(stored.map(alertKey));
  const feed = [...pushedAlerts.filter((a) => !storedKeys.has(alertKey(a))), ...stored];

  const now = useNow((at) => nextChange(feed, taps, model, at));

  const cards = feed.map((alert) => {
    const remote = remoteDecisions[alert.id];
    const recorded: Answer | undefined = remote
      ? remote.accepted
        ? "accepted"
        : "declined"
      : history.data?.answers[alert.id];
    return { alert, state: cardState(alert, taps[alertKey(alert)], recorded, now) };
  });
  const waiting = cards.filter((c) => needsAnswer(c.state)).length;

  // Announce arrivals: every one of them, though a burst makes one sound.
  const announcedRef = useRef(new Set<string>());
  const { notify } = notifications;
  useEffect(() => {
    const fresh = pushedAlerts.filter((a) => !announcedRef.current.has(alertKey(a)));
    if (fresh.length === 0) return;
    for (const alert of fresh) {
      announcedRef.current.add(alertKey(alert));
      notify(alert);
    }
    playAlertSound(660, 200);
  }, [pushedAlerts, notify]);

  const savings = savingsLoad.data;
  const verdict = getVerdict(gridState, connected);
  const captured = capturedFraction(savings);
  const speedBonus = model?.response_bonus_tiers[0];
  const streak = savings?.current_streak ?? 0;
  const streakMultiplier = savings?.streak_multiplier ?? 1;

  const p = gridState?.parameters;
  const m = gridState?.measurements;
  // The household's own draw, charged at the live rate.
  const costPerHour = p && m ? m.global_active_power * p.retail_price_idr : null;
  const halted = status?.phase === "paused" || status?.phase === "finished";

  return (
    <div className="ds-app">
      {/* Two badges, because readings come straight from the server and alerts only through the
          gateway, and the two fail separately. */}
      <header className="ds-app__top">
        <div className="ds-app__brandrow">
          <BrinEmblem size={30} />
          <div className="ds-app__brand">
            DSM Grid
            <span>Energy assistant</span>
          </div>
        </div>
        <button className="ds-btn ds-btn--sm" onClick={onLogout}>
          Sign out
        </button>
        <div className="ds-app__links">
          <span className="ds-app__link">
            Readings
            <ReadingsBadge connected={connected} everConnected={connectionNonce > 0} />
          </span>
          <span className="ds-app__link">
            Alert gateway
            <GatewayBadge gateway={gateway} />
          </span>
        </div>
      </header>

      <div className="ds-visually-hidden" role="status">
        <Announcement cards={cards} />
      </div>

      <main className="ds-app__body">
        <LinkNotice gateway={gateway} lost={!connected && connectionNonce > 0} />

        {tab === "alerts" && (
          <>
            {!noticeDismissed && (
              <NotificationNotice {...notifications} onDismiss={() => setNoticeDismissed(true)} />
            )}

            <h1 className="ds-title">
              Your alerts
              {cards.length > 0 && (
                <span className="ds-title__meta">
                  {cards.length} total · {waiting} waiting on you
                </span>
              )}
            </h1>

            <LoadError what="your earlier alerts" from={history} />

            {cards.map(({ alert, state }) => (
              <AlertCard
                key={alertKey(alert)}
                alert={alert}
                state={state}
                speedBonus={speedBonusLeft(alert, model, now)}
                now={now}
                onAnswer={answer}
              />
            ))}

            {cards.length === 0 && history.loading && (
              <div className="ds-skeleton ds-skeleton--card" role="status" aria-label="Loading your alerts" />
            )}
            {cards.length === 0 && history.data && !history.error && (
              <div className="ds-card ds-empty">
                <strong>Nothing to decide yet</strong>
                Alerts sent by your grid operator will appear here.
              </div>
            )}
          </>
        )}

        {tab === "now" && (
          <>
            <div className={`ds-verdict ds-verdict--${verdict.level}`}>
              <h1 className="ds-verdict__headline">{verdict.headline}</h1>
              <div className="ds-verdict__detail">{verdict.detail}</div>
              {/* Why. */}
              {verdict.cause && (
                <div className="ds-verdict__cause">Because {verdict.cause}.</div>
              )}
            </div>

            {halted && connected && (
              <Notice tone="pending" title={status.phase === "paused" ? "The simulation is paused" : "The simulation has ended"}>
                Readings have stopped at the last one shown here.
              </Notice>
            )}

            {/* Draw, rate and what the two multiply out to, in one panel. */}
            <div className="ds-card ds-card--pad-sm ds-stack">
              <h2 className="ds-title">Your usage</h2>
              <div className="ds-grid ds-grid--pair">
                <Metric
                  label="You're using"
                  value={m ? m.global_active_power.toFixed(2) : "—"}
                  sub="kW"
                />
                <Metric
                  label="Rate"
                  value={p ? `Rp ${Math.round(p.retail_price_idr).toLocaleString()}` : "—"}
                  sub="per kWh"
                />
              </div>
              {costPerHour !== null && (
                <p className="ds-muted">
                  That&apos;s about{" "}
                  <strong>Rp {Math.round(costPerHour).toLocaleString()}</strong> per hour if
                  you keep going at this rate.
                </p>
              )}
              {connected && p?.price_spike_triggered && (
                <Notice tone="pending" title="Price spike active">
                  Deferring heavy usage now saves the most.
                </Notice>
              )}
            </div>

            {p && (
              <details className="ds-details">
                <summary>Grid detail</summary>
                <div className="ds-details__body">
                  {/*
                      --pair, not --2/--4: this sits in the fixed-width app column, so it must not
                      re-flow with the browser window.
                  */}
                  <div className="ds-grid ds-grid--pair">
                    <Metric
                      label="Spare capacity"
                      value={`${p.reserve_margin_pct.toFixed(1)}%`}
                      sub="how much headroom the grid has left"
                    />
                    <Metric
                      label="Frequency"
                      value={`${p.frequency_hz.toFixed(2)} Hz`}
                      sub="50 Hz means supply matches demand"
                    />
                    <Metric
                      label="Clean energy"
                      value={`${(p.renewable_fraction * 100).toFixed(0)}%`}
                      sub={`solar ${p.solar_output_kw.toFixed(0)} kW · wind ${p.wind_output_kw.toFixed(0)} kW`}
                    />
                    <Metric
                      label="Your voltage"
                      value={`${m?.voltage?.toFixed(1) ?? "—"} V`}
                      sub="nominal 220 V"
                    />
                  </div>
                </div>
              </details>
            )}
          </>
        )}

        {tab === "savings" && (
          <>
            <LoadError what="your savings" from={savingsLoad} />

            {/* Energy first, money second. */}
            <div className="ds-card ds-stack">
              <h1 className="ds-title">Energy you helped shift</h1>
              <div className="ds-metric ds-metric--hero">
                <span className="ds-metric__value">{savings ? `${kwh(savings.total_kwh)} kWh` : "—"}</span>
                <span className="ds-metric__sub">
                  {savings ? (
                    <>
                      worth about <strong>Rp {idr(savings.total_credit_idr)}</strong> in bill credit
                    </>
                  ) : savingsLoad.loading ? (
                    "Loading your total…"
                  ) : (
                    "Not available right now"
                  )}
                </span>
              </div>
              {/* How much of what was actually asked for. */}
              {captured !== null && savings && (
                <div>
                  {/* The figures are written out below it. */}
                  <div className="ds-progress" aria-hidden="true">
                    <div
                      className="ds-progress__fill"
                      style={{ width: `${captured * 100}%` }}
                    />
                  </div>
                  <div className="ds-progress-legend">
                    <span>
                      {kwh(savings.total_kwh)} of {kwh(savings.offered_kwh)} kWh asked
                    </span>
                    <span>
                      <strong>{Math.round(captured * 100)}%</strong>
                    </span>
                  </div>
                </div>
              )}

              {/* The household's record, as a grouped list rather than three boxed figures. */}
              <div className="ds-group">
                <div className="ds-group__row">
                  <span className="ds-group__label">Alerts you answered</span>
                  <span className="ds-group__value">
                    {savings ? `${savings.accepted_count} accepted · ${savings.declined_count} declined` : "—"}
                  </span>
                </div>
                {waiting > 0 && (
                  <div className="ds-group__row">
                    <span className="ds-group__label">Still waiting on you</span>
                    <span className="ds-group__value">{waiting}</span>
                  </div>
                )}
                {streak > 1 && (
                  <div className="ds-group__row">
                    <span className="ds-group__label">Accepted in a row</span>
                    <span className="ds-group__value">
                      {streak} · earning {multiplier(streakMultiplier)}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Where it came from, by grid condition. */}
            <div className="ds-card ds-card--pad-sm">
              <h2 className="ds-title">Where it came from</h2>
              {!savings ? (
                <p className="ds-muted">{savingsLoad.loading ? "Loading…" : "Not available right now."}</p>
              ) : savings.by_parameter.length === 0 ? (
                <div className="ds-empty">
                  <strong>Nothing yet</strong>
                  Accept an alert and the energy you shift shows up here.
                </div>
              ) : (
                savings.by_parameter.map((b) => (
                  <div key={b.key} className="ds-ledger">
                    <span className="ds-ledger__what">
                      {PARAMETER_LABELS[b.key] ?? b.key}
                      <span className="ds-ledger__when">
                        {b.responses} {b.responses === 1 ? "alert" : "alerts"} ·{" "}
                        {kwh(b.kwh)} kWh
                      </span>
                    </span>
                    <span className="ds-ledger__amount">Rp {idr(b.credit_idr)}</span>
                  </div>
                ))
              )}
            </div>

            {/*
                What the household is currently earning above the base rate, folded in beside the
                disclaimer that explains those same multipliers.
            */}
            <details className="ds-details">
              <summary>How this is worked out</summary>
              <div className="ds-details__body ds-stack">
                <p className="ds-muted">
                  This is an <strong>estimate</strong>, not a billed figure. Each alert
                  asks for a different amount depending on the grid condition and how
                  urgent it is, credited at that alert&rsquo;s own rate (Rp
                  300–2,000/kWh). Nothing here is read from your meter.
                </p>
                {savings && savings.accepted_count > 0 && (
                  <div>
                    <div className="ds-row">
                      <span>Answering fast</span>
                      <span className="ds-row__mono">
                        {speedBonus ? `up to ${multiplier(speedBonus.multiplier)}` : "—"}
                      </span>
                    </div>
                    <div className="ds-row ds-row--last">
                      <span>Accepting in a row</span>
                      <span className="ds-row__mono">
                        {/*
                            The ceiling, and where they actually are on the way to it — a
                            theoretical maximum on its own is the one number here nobody can act on.
                        */}
                        {streak > 1 && `${multiplier(streakMultiplier)} now · `}
                        up to{" "}
                        {multiplier(
                          1 + (model?.streak_step ?? 0) * (model?.streak_max_steps ?? 0)
                        )}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </details>
          </>
        )}

        {gridState && (
          <div className="ds-app__foot">
            Simulated time {gridState.timestamp}, minute {gridState.tick.toLocaleString()}
          </div>
        )}
      </main>

      <nav className="ds-tabbar" aria-label="Sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            aria-current={tab === t.id ? "page" : undefined}
            className="ds-tab"
            onClick={() => {
              setTab(t.id);
              window.scrollTo(0, 0);
            }}
          >
            <span className="ds-tab__mark">
              <Icon name={t.icon} size={22} />
            </span>
            {t.label}
            {t.id === "alerts" && waiting > 0 && (
              <span className="ds-tab__badge">
                {waiting}
                <span className="ds-visually-hidden"> waiting on you</span>
              </span>
            )}
          </button>
        ))}
      </nav>
    </div>
  );
}

/** Says when alerts and answers cannot get through, or get through without a real board. */
function LinkNotice({ gateway, lost }: { gateway: GatewayState; lost: boolean }) {
  if (lost) {
    return (
      <Notice tone="error" title="This device has lost the server">
        Trying again. Until it is back, new alerts can&rsquo;t reach you and answers can&rsquo;t be sent.
      </Notice>
    );
  }
  if (gateway === "down") {
    return (
      <Notice tone="pending" title="Alerts can&rsquo;t reach you right now">
        The gateway that carries alerts and answers is offline. Your grid readings come by a different route and are
        not affected.
      </Notice>
    );
  }
  if (gateway === "simulated") {
    return (
      <Notice title="The gateway is simulated">
        A program is standing in for the real one. You can answer alerts as usual, but no equipment is switched.
      </Notice>
    );
  }
  return null;
}

/** Tells a screen reader about new alerts from any tab. Each card announces its own answer. */
function Announcement({ cards }: { cards: { alert: DSMAlert; state: CardState }[] }) {
  const waiting = cards.filter((c) => needsAnswer(c.state));
  if (waiting.length === 0) return null;
  return (
    <>
      {waiting.length} {waiting.length === 1 ? "alert is" : "alerts are"} waiting on you. Newest: {plainTitle(waiting[0].alert.title)}
    </>
  );
}

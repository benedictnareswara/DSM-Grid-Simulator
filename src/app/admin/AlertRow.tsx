"use client";

import { plainTitle, throttleLine } from "@/lib/domain";
import { canRelay, type GatewayState } from "@/lib/gateway";
import { isFailed, type Outcome } from "@/lib/outcome";
import type { DSMAlert, DSMResponse } from "@/lib/types";

/** One row of the alert feed. */
export function AlertRow({
  alert,
  outcome,
  isPushing,
  gateway,
  problem,
  responses,
  onPush,
  onIgnore,
  onUndoIgnore,
}: {
  alert: DSMAlert;
  outcome: Outcome | null;
  isPushing: boolean;
  gateway: GatewayState;
  /** Why the last action on this row did not work, if it didn't. */
  problem?: string;
  responses: DSMResponse[];
  onPush: (alert: DSMAlert) => void;
  onIgnore: (alert: DSMAlert) => void;
  onUndoIgnore: (alert: DSMAlert) => void;
}) {
  const accepted = responses.filter((r) => r.accepted).length;
  const declined = responses.length - accepted;
  const failed = isFailed(outcome);
  const throttle = throttleLine(alert);

  // Say what actually went wrong.
  const failureText =
    outcome === "failed-request"
      ? "Not delivered: the push request failed"
      : alert.auto_push_status === "esp32_offline"
        ? "Not delivered: no gateway when autopush tried"
        : "Not delivered: no gateway confirmed it";

  return (
    <div
      className={`ds-alert ds-alert--${alert.severity} ${outcome === "ignored" ? "ds-alert--dimmed" : ""}`}
    >
      <div className="ds-alert__strip">
        <span className="ds-alert__sev">{alert.severity}</span>
        <span className="ds-alert__time">{alert.timestamp}</span>
      </div>
      <div className="ds-alert__body">
        <div className="ds-alert__head">
          <div className="ds-flex-1">
            <div className="ds-alert__title">{plainTitle(alert.title)}</div>
            <div className="ds-alert__msg">{alert.message}</div>
          </div>

          <div className="ds-alert__actions">
            {outcome === null && (
              <>
                <button
                  className="ds-btn ds-btn--primary ds-btn--sm"
                  onClick={() => onPush(alert)}
                  disabled={isPushing}
                >
                  {isPushing ? "Pushing…" : "Push"}
                </button>
                <button className="ds-btn ds-btn--sm" onClick={() => onIgnore(alert)}>
                  Ignore
                </button>
              </>
            )}
            {failed && (
              <button
                className="ds-btn ds-btn--primary ds-btn--sm"
                onClick={() => onPush(alert)}
                disabled={isPushing || !canRelay(gateway)}
                title={
                  canRelay(gateway)
                    ? "Push this alert to the gateway again"
                    : "There is no gateway to carry it, so a resend would fail too"
                }
              >
                {isPushing ? "Resending…" : "Resend"}
              </button>
            )}
            {failed && (
              <button className="ds-btn ds-btn--sm" onClick={() => onIgnore(alert)} disabled={isPushing}>
                Ignore
              </button>
            )}
            {outcome === "ignored" && (
              <button className="ds-btn ds-btn--sm" onClick={() => onUndoIgnore(alert)}>
                Undo
              </button>
            )}
          </div>
        </div>

        {problem && (
          <p className="ds-alert__problem" role="alert">
            {problem}
          </p>
        )}

        <div className="ds-alert__tags">
          {outcome === "sending" && (
            <span className="ds-tag ds-tag--sending" title="Waiting for the gateway to confirm it forwarded this alert">
              Sending through the gateway…
            </span>
          )}
          {outcome === "auto-pushed" && <span className="ds-tag ds-tag--auto">Auto-delivered</span>}
          {outcome === "pushed" && <span className="ds-tag ds-tag--ok">Delivered</span>}
          {failed && <span className="ds-tag ds-tag--bad">{failureText}</span>}
          {outcome === "ignored" && <span className="ds-tag">Ignored</span>}
          {/* What this alert is asking for, in the operator's own units. */}
          {alert.expected_shed_kwh ? (
            <span
              className="ds-tag"
              title="Modelled load reduction per household that accepts, by parameter and severity"
            >
              {alert.expected_shed_kwh.toFixed(2)} kWh ask
            </span>
          ) : null}
          {/* The same ask as the setpoint a load controller would hold. */}
          {throttle ? (
            <span
              className="ds-tag"
              title="The same ask as a setpoint: the watts to shed, and for how long"
            >
              {throttle}
            </span>
          ) : null}
          {responses.length > 0 && (
            <>
              <span
                className="ds-tag"
                // The names, on hover.
                title={responses
                  .map((r) => `${r.username || "(anonymous)"} — ${r.accepted ? "accepted" : "declined"}`)
                  .join("\n")}
              >
                {responses.length} {responses.length === 1 ? "response" : "responses"}
              </span>
              {accepted > 0 && <span className="ds-tag ds-tag--ok">{accepted} accepted</span>}
              {declined > 0 && <span className="ds-tag">{declined} declined</span>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

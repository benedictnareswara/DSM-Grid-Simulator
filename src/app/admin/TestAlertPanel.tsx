"use client";

import { useState } from "react";
import { apiPushTestAlert, errorText } from "@/hooks/useGridWebSocket";
import type { Fetched } from "@/hooks/useFetched";
import { Dialog } from "@/components/Dialog";
import { LoadError } from "@/components/LoadError";
import { Icon } from "@/components/Icon";
import { Notice } from "@/components/Notice";
import { PARAMETER_LABELS, PARAMETERS, SEVERITIES } from "@/lib/constants";
import { defaultWindowMinutes, idr, kwh, previewSetpoint } from "@/lib/domain";
import { PARAMETER_CONFIGS, type GridState, type IncentiveModel } from "@/lib/types";

/** Compose an alert by hand and push it down the ordinary path. */
export function TestAlertPanel({
  gridState,
  incentives: incentivesLoad,
  onClose,
  onSent,
}: {
  /** For the "currently over its line" readout, as in ThresholdPanel. */
  gridState: GridState | null;
  /** `GET /api/incentives` — the served shed and window tables. */
  incentives: Fetched<IncentiveModel>;
  onClose: () => void;
  /** Fired after a successful push, so the feed refetches. */
  onSent: () => void;
}) {
  const incentives = incentivesLoad.data;
  const [parameter, setParameter] = useState("peak_load");
  const [severity, setSeverity] = useState("critical");
  // The two number fields as typed; null = untouched. Kept as text so that a field can be emptied on
  // the way to another number, rather than springing back to its default under the operator's cursor.
  const [windowText, setWindowText] = useState<string | null>(null);
  const [wattsText, setWattsText] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The server's own default for this severity, until the operator sets one.
  const defaultWindow = defaultWindowMinutes(incentives, severity) ?? 120;
  const effectiveWindow = windowText === null ? defaultWindow : Number(windowText);
  // null = left to the server to derive. A number here is an override.
  const watts = wattsText ? Number(wattsText) : null;

  const preview = previewSetpoint(incentives, parameter, severity, effectiveWindow);
  const effectiveWatts = watts ?? preview?.watts ?? null;
  // Overriding the setpoint restates the energy ask; show what it becomes.
  const effectiveShed =
    watts != null && effectiveWindow > 0
      ? Math.round(((watts * effectiveWindow) / 60_000) * 1000) / 1000
      : preview?.shedKwh ?? null;

  // Whether this parameter is actually over its line right now.
  const config = PARAMETER_CONFIGS.find((c) => c.parameter === parameter);
  const live =
    gridState && config ? Boolean(gridState.parameters[config.triggeredKey]) : null;

  async function send() {
    setSending(true);
    setError(null);
    try {
      await apiPushTestAlert({
        parameter,
        severity,
        duration_minutes: effectiveWindow,
        // Only when overridden — an untouched form produces an alert arithmetically identical to a
        // triggered one.
        ...(watts != null ? { target_reduction_w: watts } : {}),
      });
      onSent();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setSending(false);
    }
  }

  return (
    <Dialog variant="panel" label="Send a test alert" onClose={onClose}>
      <div className="ds-sheet-panel__head">
        <div>
          <h2 className="ds-header__title">Send a test alert</h2>
          <p className="ds-header__sub">
            Goes out through the gateway like any other alert. Households can
            answer it, and it counts.
          </p>
        </div>
        <button
          className="ds-btn ds-btn--ghost ds-btn--icon"
          onClick={onClose}
          aria-label="Close"
        >
          <Icon name="close" size={18} />
        </button>
      </div>

      <LoadError what="the incentive model" from={incentivesLoad} />
      {error && <Notice tone="error" title="The alert was not sent">{error}</Notice>}

      <div className="ds-stack ds-stack--sm">
        <div className="ds-field">
          <label className="ds-field__label" htmlFor="test-parameter">
            Alert type
          </label>
          <select
            id="test-parameter"
            className="ds-select"
            value={parameter}
            onChange={(e) => {
              setParameter(e.target.value);
              setWattsText(null);
            }}
          >
            {PARAMETERS.filter(Boolean).map((p) => (
              <option key={p} value={p}>
                {PARAMETER_LABELS[p] ?? p}
              </option>
            ))}
          </select>
        </div>

        <div className="ds-field">
          <label className="ds-field__label" htmlFor="test-severity">
            Severity
          </label>
          <select
            id="test-severity"
            className="ds-select"
            value={severity}
            onChange={(e) => {
              setSeverity(e.target.value);
              // Both defaults key off severity, so a change re-derives them.
              setWindowText(null);
              setWattsText(null);
            }}
          >
            {SEVERITIES.filter(Boolean).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <p className="ds-muted ds-muted--xs">
            Chosen, not derived — the gate is not asked whether it would have
            fired at this level.
          </p>
        </div>

        <div className="ds-field">
          <label className="ds-field__label" htmlFor="test-window">
            Window (minutes)
          </label>
          <input
            id="test-window"
            type="number"
            className="ds-input"
            min={1}
            max={1440}
            value={windowText ?? defaultWindow}
            onChange={(e) => {
              setWindowText(e.target.value);
              setWattsText(null);
            }}
          />
          <p className="ds-muted ds-muted--xs">
            How long the household is asked to hold the reduction for.
            Default for {severity} is {defaultWindow} min.
          </p>
        </div>

        <div className="ds-field">
          <label className="ds-field__label" htmlFor="test-watts">
            Target power reduction (W)
          </label>
          <input
            id="test-watts"
            type="number"
            className="ds-input"
            min={0}
            step={50}
            value={wattsText ?? preview?.watts ?? ""}
            placeholder={preview ? String(preview.watts) : "derived from severity"}
            onChange={(e) => setWattsText(e.target.value)}
          />
          {/* The honest label on the number in the box: whose it is. */}
          <p className="ds-muted ds-muted--xs">
            {watts == null
              ? "Derived from the shed model, the same way a triggered alert's is. Clear the field to keep it that way."
              : "Overridden — the energy ask below is derived back from this, so it will differ from a real alert of this kind."}
          </p>
        </div>
      </div>

      {/* What the household will actually be asked for, before sending. */}
      <div className="ds-sheet">
        <div className="ds-sheet__row">
          <span className="ds-sheet__label">Asks for</span>
          <span className="ds-sheet__value">
            {effectiveShed != null && effectiveWatts != null
              ? `${kwh(effectiveShed)} kWh — about ${idr(effectiveWatts)} W for ${effectiveWindow} min`
              : effectiveWindow > 0
                ? "not known until the incentive model loads"
                : "needs a window of at least one minute"}
          </span>
        </div>
        <div className="ds-sheet__row">
          <span className="ds-sheet__label">Right now</span>
          <span className="ds-sheet__value">
            {live === null
              ? "no reading yet"
              : live
                ? "this parameter is over its threshold"
                : "this parameter is not over its threshold"}
          </span>
        </div>
      </div>

      {live === false && (
        <Notice tone="pending">
          The alert quotes live readings, so its wording will describe a grid
          that is not actually in this state. That is honest rather than
          broken — but a price alert on a calm grid will report no saving.
        </Notice>
      )}

      <div className="ds-modal__actions">
        <button className="ds-btn" disabled={sending} onClick={onClose}>
          Cancel
        </button>
        <button
          className="ds-btn ds-btn--primary"
          disabled={sending || !(effectiveWindow > 0) || effectiveWatts == null}
          onClick={send}
        >
          {sending ? "Sending…" : "Send alert"}
        </button>
      </div>

      <p className="ds-muted ds-muted--xs">
        Recorded in the audit log. With no gateway attached it lands as
        &ldquo;not delivered&rdquo; and reaches nobody — which is worth
        testing too.
      </p>
    </Dialog>
  );
}

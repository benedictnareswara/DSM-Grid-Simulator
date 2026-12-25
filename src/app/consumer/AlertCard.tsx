"use client";

import { useRef } from "react";
import { Notice } from "@/components/Notice";
import { closesAt, needsAnswer, type Answer, type AnswerFailure, type CardState } from "@/lib/answers";
import { estimatedCredit, idr, kwh, multiplier, plainTitle, shedKwh, throttleLine } from "@/lib/domain";
import { clock } from "@/lib/format";
import { DEFAULT_PARAMETER_ASK, PARAMETER_ASKS, type DSMAlert } from "@/lib/types";

const WORD: Record<Answer, string> = { accepted: "accept", declined: "decline" };

const FAILURE: Record<AnswerFailure, string> = {
  "gateway-down": "The gateway that carries answers was offline. Answer again once Alert gateway at the top stops reading Down.",
  unconfirmed: "The gateway took it but never confirmed it. Please answer again.",
  "no-server": "There was no reply from the server. Check your connection, then answer again.",
  "server-error": "The server had a problem with it. Please answer again.",
};

const BADGE: Partial<Record<CardState["phase"], string>> = {
  sending: "Sending…",
  failed: "Not sent",
  closed: "Closed",
};

/** One alert, stating the commitment before asking for a decision. */
export function AlertCard({
  alert,
  state,
  speedBonus,
  now,
  onAnswer,
}: {
  alert: DSMAlert;
  state: CardState;
  /** The best speed bonus an answer given now would earn. */
  speedBonus: { multiplier: number; label: string } | null;
  now: number;
  onAnswer: (alert: DSMAlert, action: Answer) => void;
}) {
  const ask = PARAMETER_ASKS[alert.parameter] ?? DEFAULT_PARAMETER_ASK;
  // The floor: rate × shed, no multipliers.
  const credit = estimatedCredit(alert);
  const shed = shedKwh(alert);
  const throttle = throttleLine(alert);
  const closes = closesAt(alert);
  const outcomeRef = useRef<HTMLDivElement>(null);

  const reply = (action: Answer) => {
    onAnswer(alert, action);
    // The buttons are about to go, and would take the keyboard focus with them.
    outcomeRef.current?.focus();
  };

  return (
    <article className={`ds-alert ds-alert--${alert.severity}`} aria-label={`${alert.severity} alert: ${plainTitle(alert.title)}`}>
      <div className="ds-alert__strip">
        <span className="ds-alert__sev">{alert.severity}</span>
        {alert.received_at != null && (
          <span className="ds-alert__time">Received {clock(alert.received_at, now)}</span>
        )}
      </div>
      <div className="ds-alert__body">
        <div className="ds-alert__head">
          <div className="ds-flex-1">
            <h2 className="ds-alert__title">{plainTitle(alert.title)}</h2>
            <div className="ds-alert__msg">{alert.message}</div>
          </div>
          {state.phase === "answered" ? (
            <span className={`ds-badge ds-badge--${state.action}`}>
              {state.action === "accepted" ? "Accepted" : "Declined"}
            </span>
          ) : (
            BADGE[state.phase] && (
              <span className={`ds-badge ds-badge--${state.phase}`}>{BADGE[state.phase]}</span>
            )
          )}
        </div>

        <div ref={outcomeRef} tabIndex={-1} className="ds-alert__outcome" aria-live="polite">
          {state.phase === "failed" && (
            <Notice tone="error" title={`Your ${WORD[state.action]} didn’t reach the operator`}>
              {FAILURE[state.reason]}
            </Notice>
          )}
          {state.phase === "sending" && (
            <div className="ds-outcome ds-outcome--quiet">
              <strong>Sending your {WORD[state.action]}.</strong> It counts once the gateway confirms it, usually
              within a few seconds.
            </div>
          )}
          {state.phase === "answered" &&
            (state.action === "accepted" ? (
              <div className="ds-outcome">
                <strong>You accepted.</strong> What you agreed to do: {ask}
                {credit > 0 && ` Worth at least Rp ${idr(credit)}, for an estimated ${kwh(shed)} kWh shifted.`}
              </div>
            ) : (
              <div className="ds-outcome ds-outcome--quiet">
                <strong>You declined.</strong> Nothing changes: you carry on at the standard rate and earn no credit
                for this one.
              </div>
            ))}
          {state.phase === "closed" && (
            <div className="ds-outcome ds-outcome--quiet">
              <strong>This alert can no longer be answered.</strong>{" "}
              {state.refused ?? (closes !== null && `Answers closed at ${clock(closes, now)}.`)}
              {state.unsent && ` Your ${WORD[state.unsent]} never reached the operator, so it was not counted.`}
            </div>
          )}
        </div>

        {needsAnswer(state) && (
          <>
            {/* The commitment, then the choice, then the terms: both buttons have to fit on a small phone
                without scrolling. */}
            <p className="ds-alert__ask">{ask}</p>
            <div className="ds-alert__actions">
              <button className="ds-btn ds-btn--accept ds-flex-1" onClick={() => reply("accepted")}>
                Accept and reduce usage
              </button>
              <button className="ds-btn" onClick={() => reply("declined")}>
                Decline
              </button>
            </div>
            <dl className="ds-sheet">
              {/* The same ask as the setpoint a load controller holds. */}
              {throttle && <SheetRow label="Roughly">{throttle}</SheetRow>}
              <SheetRow label="If accept">
                {credit > 0
                  ? `Earn at least Rp ${idr(credit)} in bill credit (est. for ${kwh(shed)} kWh shifted).`
                  : "You help stabilise the grid. No bill credit applies to this alert."}
              </SheetRow>
              {credit > 0 && speedBonus && (
                <SheetRow label="If quick">
                  Answer {speedBonus.label} and it&rsquo;s worth {multiplier(speedBonus.multiplier)}, about Rp{" "}
                  {idr(credit * speedBonus.multiplier)}.
                </SheetRow>
              )}
              <SheetRow label="If decline">Nothing changes. Keep using power as normal at the standard rate.</SheetRow>
              {closes !== null && <SheetRow label="Answer by">{clock(closes, now)}</SheetRow>}
            </dl>
            {alert.incentive && <p className="ds-muted">{alert.incentive}</p>}
          </>
        )}
      </div>
    </article>
  );
}

function SheetRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="ds-sheet__row">
      <dt className="ds-sheet__label">{label}</dt>
      <dd className="ds-sheet__value">{children}</dd>
    </div>
  );
}

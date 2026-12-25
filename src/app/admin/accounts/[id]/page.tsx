"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  apiGetUserProfile,
  apiSetUserPassword,
  apiApproveUser,
  apiSuspendUser,
  apiReinstateUser,
} from "@/hooks/useGridWebSocket";
import { useAuth } from "@/hooks/useAuth";
import { useFetched } from "@/hooks/useFetched";
import { LoadError } from "@/components/LoadError";
import { useAdminSocket } from "../../GridSocketProvider";
import { duration, idr, kwh, plainTitle } from "@/lib/domain";
import { PageHeader } from "@/components/PageHeader";
import { fmt } from "@/lib/format";
import { Notice } from "@/components/Notice";

/** One household's full record. */
export default function AccountProfilePage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { user: me } = useAuth();

  const [pw, setPw] = useState("");
  const [pwConfirm, setPwConfirm] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  const { historyNonce, accountsNonce } = useAdminSocket();
  const load = useFetched(id, `${nonce}|${historyNonce}|${accountsNonce}`, async () => ({
    // Null inside a successful load: the server answered, and there is no such account.
    profile: await apiGetUserProfile(id),
  }));

  const act = useCallback(
    async (fn: (id: string) => Promise<{ ok: boolean; status: number; message?: string }>, verb: string) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      const res = await fn(id);
      if (!res.ok) setError(res.message ?? `Could not ${verb} (HTTP ${res.status}).`);
      else setNotice(res.message ?? `Account ${verb}d.`);
      setBusy(false);
      setNonce((n) => n + 1);
    },
    [id]
  );

  const submitPassword = useCallback(async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await apiSetUserPassword(id, pw);
    if (!res.ok) {
      setError(res.message ?? `Could not set the password (HTTP ${res.status}).`);
    } else {
      setNotice(res.message ?? "Password updated.");
      setPw("");
      setPwConfirm("");
    }
    setBusy(false);
    setNonce((n) => n + 1);
  }, [id, pw]);

  if (load.loading) {
    return (
      <div className="ds-page">
        <PageHeader title="Account" back={{ href: "/admin/accounts", label: "Accounts" }} />
        {/* A skeleton at the final shape, like every other admin page. */}
        <div className="ds-grid ds-grid--2">
          <div className="ds-stack">
            <div className="ds-skeleton ds-skeleton--card" />
            <div className="ds-skeleton ds-skeleton--card" />
          </div>
          <div className="ds-stack">
            <div className="ds-skeleton ds-skeleton--card" />
            <div className="ds-skeleton ds-skeleton--card" />
          </div>
        </div>
      </div>
    );
  }

  if (load.data === null) {
    return (
      <div className="ds-page">
        <PageHeader title="Account" back={{ href: "/admin/accounts", label: "Accounts" }} />
        <LoadError what="this account" from={load} />
      </div>
    );
  }

  const { profile } = load.data;
  if (!profile) {
    return (
      <div className="ds-page">
        <PageHeader title="Account" back={{ href: "/admin/accounts", label: "Accounts" }} />
        <div className="ds-card">
          <div className="ds-empty">
            <strong>No such account</strong>
            It may have been deleted. <Link href="/admin/accounts" className="ds-link-strong">Back to accounts</Link>
          </div>
        </div>
      </div>
    );
  }

  const u = profile.user;
  const isSelf = u.id === me?.id;
  const pwValid = pw.length >= 8 && pw === pwConfirm;

  return (
    <div className="ds-page">
      <PageHeader
        title={u.username}
        subtitle={`${u.role === "admin" ? "Operator" : "Household"} account, ${u.status}`}
        back={{ href: "/admin/accounts", label: "Accounts" }}
      />

      <LoadError what="this account" from={load} />
      {error && <Notice tone="error" title={error} />}
      {notice && !error && <Notice>{notice}</Notice>}

      <div className="ds-grid ds-grid--2">
        <div className="ds-stack">
          {/* ── Profile ── */}
          <div className="ds-card ds-card--strip">
            {/*
                No status chip here: PageHeader's subtitle prints the role and status about 30px above
                this strip, and the definition list below prints it a third time.
            */}
            <div className="ds-card__head">
              <span className="ds-card__title">Profile</span>
            </div>
            <div className="ds-card__body">
              <dl className="ds-dl">
                <dt>Username</dt>
                <dd>{u.username}</dd>
                <dt>Email</dt>
                <dd>{u.email}</dd>
                <dt>Role</dt>
                <dd>{u.role}</dd>
                <dt>Status</dt>
                <dd>{u.status}</dd>
                <dt>Registered</dt>
                <dd>{fmt(u.created_at)}</dd>
                <dt>Approved</dt>
                <dd>
                  {fmt(u.approved_at)}
                  {u.approved_by_username && ` by ${u.approved_by_username}`}
                </dd>
                <dt>Last sign-in</dt>
                <dd>{fmt(u.last_login_at)}</dd>
                <dt>Password</dt>
                <dd className="ds-muted">
                  Stored as a bcrypt hash — one-way, so it cannot be shown or recovered.
                  Use Reset below.
                </dd>
              </dl>

              <div className="ds-actions">
                {u.status === "pending" && (
                  <button
                    className="ds-btn ds-btn--sm ds-btn--primary"
                    disabled={busy}
                    onClick={() => act(apiApproveUser, "approve")}
                  >
                    Approve
                  </button>
                )}
                {u.status === "suspended" ? (
                  <button
                    className="ds-btn ds-btn--sm"
                    disabled={busy}
                    onClick={() => act(apiReinstateUser, "reinstate")}
                  >
                    Reinstate
                  </button>
                ) : (
                  <button
                    className="ds-btn ds-btn--sm"
                    disabled={busy || isSelf}
                    title={isSelf ? "You cannot suspend your own account" : undefined}
                    onClick={() => act(apiSuspendUser, "suspend")}
                  >
                    Suspend
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* ── Password reset ── */}
          <div className="ds-card ds-card--strip">
            <div className="ds-card__head">
              <span className="ds-card__title">Reset password</span>
              <span className="ds-card__meta">signs them out</span>
            </div>
            <div className="ds-card__body ds-stack">
              <p className="ds-muted">
                Sets a new password for <strong>{u.username}</strong> and revokes every
                session they have open. Tell them the new password yourself — it is not
                shown again and is never written to the audit log.
              </p>
              <label className="ds-field">
                <span className="ds-field__label">New password</span>
                <input
                  type="password"
                  className="ds-input"
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                  placeholder="at least 8 characters"
                  autoComplete="new-password"
                />
              </label>
              <label className="ds-field">
                <span className="ds-field__label">Confirm</span>
                <input
                  type="password"
                  className="ds-input"
                  value={pwConfirm}
                  onChange={(e) => setPwConfirm(e.target.value)}
                  autoComplete="new-password"
                />
                {pwConfirm.length > 0 && pw !== pwConfirm && (
                  <span className="ds-field__hint">Passwords do not match.</span>
                )}
              </label>
              <button
                className="ds-btn ds-btn--danger"
                disabled={busy || !pwValid}
                onClick={submitPassword}
              >
                Set password
              </button>
            </div>
          </div>
        </div>

        <div className="ds-stack">
          {/* ── Participation ── */}
          <div className="ds-card ds-card--strip">
            <div className="ds-card__head">
              <span className="ds-card__title">Participation</span>
              <span className="ds-card__meta">
                {profile.accepted_count} accepted · {profile.declined_count} declined
              </span>
            </div>
            <div className="ds-card__body">
              {/* Can this household be counted on? */}
              <div className="ds-row">
                <span>Reliability</span>
                <span className="ds-muted">
                  {Math.round((profile.accept_rate ?? 0) * 100)}% accepted
                  {profile.median_latency_seconds != null &&
                    ` · ${duration(profile.median_latency_seconds)} median reply`}
                </span>
                <ScoreBadge score={profile.reliability_score ?? 0} />
              </div>
              <div className="ds-row">
                <span>Energy shifted</span>
                <span className="ds-row__mono">{kwh(profile.total_kwh ?? 0)} kWh</span>
              </div>
              <div className="ds-row">
                <span>Estimated credit</span>
                <span className="ds-row__mono">Rp {idr(profile.estimated_credit_idr)}</span>
              </div>
              <div className="ds-row ds-row--last">
                <span>Current streak</span>
                <span className="ds-row__mono">
                  {profile.current_streak
                    ? `${profile.current_streak} in a row`
                    : "not on a streak"}
                </span>
              </div>

              {/*
                  The list below had no heading, so it read as four more summary rows rather than as
                  individual answers.
              */}
              <h3 className="ds-subhead ds-subhead--spaced">Recent answers</h3>

              {profile.recent_responses.length === 0 ? (
                <div className="ds-empty">
                  <strong>No responses yet</strong>
                  This household has not answered an alert.
                </div>
              ) : (
                profile.recent_responses.map((r) => (
                  <div key={r.id} className="ds-row">
                    <span>{plainTitle(r.alert_title)}</span>
                    <span
                      className={`ds-badge ${
                        r.accepted ? "ds-badge--accepted" : "ds-badge--declined"
                      }`}
                    >
                      {r.accepted ? "Accepted" : "Declined"}
                    </span>
                    <span className="ds-row__mono">
                      {r.accepted && r.credit_idr ? `Rp ${idr(r.credit_idr)}` : "—"}
                    </span>
                    <span className="ds-row__mono">
                      {r.latency_seconds != null ? duration(r.latency_seconds) : "—"}
                    </span>
                    <span className="ds-row__mono">{fmt(r.responded_at)}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* ── Audit trail ── */}
          <div className="ds-card ds-card--strip ds-card--scroll">
            <div className="ds-card__head">
              <span className="ds-card__title">Audit trail</span>
              <span className="ds-card__meta">{profile.recent_audit.length} entries</span>
            </div>
            <div className="ds-card__body">
              {profile.recent_audit.length === 0 ? (
                <div className="ds-empty">
                  <strong>Nothing recorded</strong>
                  Actions on this account will appear here.
                </div>
              ) : (
                profile.recent_audit.map((a) => (
                  <div key={a.id} className="ds-row">
                    <span className="ds-row__mono">{a.action}</span>
                    <span className="ds-muted">
                      {/*
                          Who did it — "system" when nobody was signed in, e.g. the account's own
                          registration.
                      */}
                      {a.actor_label}
                    </span>
                    <span className="ds-row__mono">{fmt(a.created_at)}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Reliability as a chip, in three bands. */
function ScoreBadge({ score }: { score: number }) {
  const band = score >= 70 ? "high" : score >= 40 ? "" : "low";
  return (
    <span
      className={`ds-score ${band ? `ds-score--${band}` : ""}`}
      title="From accept rate (70%) and median reply speed (30%). Operator-facing only."
    >
      {score}
      <span className="ds-score__unit">/100</span>
    </span>
  );
}

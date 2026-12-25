"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import {
  apiApproveUser,
  apiDeleteUser,
  apiListUsers,
  type MutationResult,
} from "@/hooks/useGridWebSocket";
import type { User } from "@/lib/types";
import { useFetched } from "@/hooks/useFetched";
import { Dialog } from "@/components/Dialog";
import { LoadError } from "@/components/LoadError";
import { Notice } from "@/components/Notice";
import { useAdminSocket } from "./GridSocketProvider";

/** Households waiting to be let in, on the dashboard where an operator will see them. */
export function AccountsPanel() {
  const { accountsNonce, connectionNonce } = useAdminSocket();
  const [nonce, setNonce] = useState(0);
  const load = useFetched("accounts", `${nonce}|${accountsNonce}|${connectionNonce}`, apiListUsers);
  const users = load.data;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<User | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const act = useCallback(
    async (user: User, fn: (id: string) => Promise<MutationResult>, verb: string) => {
      setBusyId(user.id);
      setError(null);
      setNotice(null);
      const res = await fn(user.id);
      // The HTTP status decides, not the shape of the body.
      if (!res.ok) {
        setError(res.message ?? `Could not ${verb} ${user.username} (HTTP ${res.status}).`);
      } else {
        setNotice(res.message ?? `${user.username} ${verb}d.`);
      }
      setBusyId(null);
      setNonce((n) => n + 1);
    },
    []
  );

  const pending = users?.filter((u) => u.status === "pending") ?? [];

  // Nothing waiting and nothing else to show — take the space back rather than standing an empty
  // card on the dashboard.
  if (pending.length === 0 && !load.error && !error && !notice) {
    return null;
  }

  return (
    <div className="ds-card ds-card--strip">
      {/*
          Header strip as the link — the body's Approve, Suspend and Delete rule out making the
          whole card one target.
      */}
      <Link href="/admin/accounts" className="ds-card__head">
        <span className="ds-card__title">Waiting for approval</span>
        <span className="ds-card__meta">
          {users && (
            <strong>
              {pending.length} {pending.length === 1 ? "household" : "households"},{" "}
            </strong>
          )}
          review in Accounts
        </span>
      </Link>

      <div className="ds-card__body">
        <LoadError what="accounts" from={load} />
        {error && <Notice tone="error" title={error} />}
        {notice && !error && <Notice>{notice}</Notice>}

        {pending.map((u) => (
          <div key={u.id} className="ds-row">
            <Link href={`/admin/accounts/${u.id}`} className="ds-link-strong">
              {u.username}
            </Link>
            <span className="ds-row__mono">{u.email}</span>
            <span className="ds-actions ds-actions--tight">
              <button
                className="ds-btn ds-btn--sm ds-btn--primary"
                disabled={busyId === u.id}
                onClick={() => act(u, apiApproveUser, "approve")}
              >
                Approve
              </button>
              <button className="ds-btn ds-btn--sm" disabled={busyId === u.id} onClick={() => setConfirmDelete(u)}>
                Reject
              </button>
            </span>
          </div>
        ))}
      </div>

      {confirmDelete && (
        <Dialog label={`Delete ${confirmDelete.username}`} onClose={() => setConfirmDelete(null)}>
          <h2 className="ds-modal__title">Delete {confirmDelete.username}?</h2>
          <p>
            This removes the account and every response it ever gave. Tallies on past
            alerts will shrink. It cannot be undone — use <strong>Suspend</strong> if you
            only want to block sign-in.
          </p>
          <p className="ds-muted">
            The audit log keeps a record of the deletion, including the username.
          </p>
          <div className="ds-modal__actions">
            <button className="ds-btn" onClick={() => setConfirmDelete(null)}>
              Cancel
            </button>
            <button
              className="ds-btn ds-btn--danger"
              onClick={() => {
                const target = confirmDelete;
                setConfirmDelete(null);
                void act(target, apiDeleteUser, "delete");
              }}
            >
              Delete permanently
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { DELIVERY_GRACE_MS } from "@/lib/constants";
import { apiIgnoreAlert, apiPushAlert, errorText } from "@/hooks/useGridWebSocket";
import { alertKey } from "@/lib/live";
import { resolveOutcome, type Outcome } from "@/lib/outcome";
import type { DSMAlert, PersistedAlert } from "@/lib/types";

/** A copy of `record` with `key` set, or removed when there is no value for it. */
function withEntry<T>(record: Record<string, T>, key: string, value: T | null | undefined): Record<string, T> {
  const next = { ...record };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/** Who decides what happened to an alert, and the actions that change it. */
export function useAlertOutcomes({
  stored,
  onMutated,
}: {
  stored: PersistedAlert[];
  /** Called after any action, so the caller can refetch the stored rows. */
  onMutated: () => void;
}) {
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [pushing, setPushing] = useState<Set<string>>(new Set());
  const [problems, setProblems] = useState<Record<string, string>>({});

  // Memoised because `outcomeOf` closes over it: rebuilding the Map every render would give every
  // AlertRow a new callback identity on every tick.
  const storedByKey = useMemo(
    () => new Map(stored.map((s) => [s.alert_id + s.tick, s])),
    [stored]
  );

  const outcomeOf = useCallback(
    (alert: DSMAlert): Outcome | null =>
      resolveOutcome(alert, outcomes[alertKey(alert)], storedByKey.get(alertKey(alert))),
    [outcomes, storedByKey]
  );

  // A push the gateway never confirms sits in "sending" until the grace window ends.
  const awaitingEcho = stored.some((s) => s.outcome === "sending") ||
    Object.values(outcomes).includes("sending");
  useEffect(() => {
    if (!awaitingEcho) return;
    const t = setTimeout(onMutated, DELIVERY_GRACE_MS + 1_000);
    return () => clearTimeout(t);
  }, [awaitingEcho, stored, onMutated]);

  /** Record what a click led to on one row: its expected outcome, or none, and what went wrong. */
  const mark = useCallback((key: string, outcome: Outcome | null, problem?: string) => {
    setOutcomes((prev) => withEntry(prev, key, outcome));
    setProblems((prev) => withEntry(prev, key, problem));
  }, []);

  /** Push (or re-push) one alert. */
  const pushAlert = useCallback(
    async (alert: DSMAlert) => {
      const key = alertKey(alert);
      setPushing((prev) => new Set(prev).add(key));
      try {
        const result = await apiPushAlert(alert);
        // A push with no gateway attached returns 200 with esp32_connected false — fail-closed, the
        // alert was dropped, not delivered.
        mark(key, result.esp32_connected ? "sending" : "failed-gateway");
      } catch (err) {
        mark(key, "failed-request", errorText(err));
      }
      setPushing((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      onMutated();
    },
    [mark, onMutated]
  );

  /** Ignore, or undo it. Shown at once, and taken back with a reason if the server refuses. */
  const setIgnored = useCallback(
    async (alert: DSMAlert, ignored: boolean) => {
      const key = alertKey(alert);
      mark(key, ignored ? "ignored" : null);
      try {
        await apiIgnoreAlert(alert.id, alert.tick, ignored);
      } catch (err) {
        mark(key, null, `Could not ${ignored ? "ignore this" : "undo the ignore"}. ${errorText(err)}`);
      }
      onMutated();
    },
    [mark, onMutated]
  );
  const ignoreAlert = useCallback((alert: DSMAlert) => setIgnored(alert, true), [setIgnored]);
  const undoIgnore = useCallback((alert: DSMAlert) => setIgnored(alert, false), [setIgnored]);

  /** A reset purges every feed, so these outcomes describe alerts that are gone. */
  const clear = useCallback(() => {
    setOutcomes({});
    setProblems({});
    setPushing(new Set());
  }, []);

  return { outcomeOf, pushAlert, ignoreAlert, undoIgnore, pushing, problems, clear };
}
